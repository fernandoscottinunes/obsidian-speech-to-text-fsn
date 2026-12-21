import { App, Notice, PluginSettingTab, Setting } from 'obsidian';
import { PROVIDER_PRESETS } from '../api/providerPresets';
import { fetchAvailableModels } from '../api/sttClient';
import {
  deleteInstalledModel,
  downloadModel,
  findWhisperServerExecutable,
  getManagedBinDir,
  getModelFilePath,
  getPluginDataDir,
  installWhisperServer,
  WHISPER_MODELS,
} from '../api/localWhisperAssets';
import type SpeechToTextPlugin from '../main';

export class STTSettingTab extends PluginSettingTab {
  plugin: SpeechToTextPlugin;

  constructor(app: App, plugin: SpeechToTextPlugin) {
    super(app, plugin);
    this.plugin = plugin;
  }

  display(): void {
    const { containerEl } = this;
    containerEl.empty();
    const t = this.plugin.t.bind(this.plugin);
    containerEl.createEl('h2', { text: t('settingsTitle') });

    new Setting(containerEl)
      .setName(t('settingUiLanguageName'))
      .setDesc(t('settingUiLanguageDesc'))
      .addDropdown((dropdown) =>
        dropdown
          .addOption('system', t('settingUiOptionSystem'))
          .addOption('en', t('settingUiOptionEn'))
          .addOption('pt', t('settingUiOptionPt'))
          .setValue(this.plugin.settings.uiLanguage)
          .onChange(async (value) => {
            this.plugin.settings.uiLanguage = value === 'pt' || value === 'system' ? value : 'en';
            await this.plugin.saveSettings();
            this.plugin.applyLanguage();
          }),
      );

    new Setting(containerEl)
      .setName(t('settingUseDefaultSourceName'))
      .setDesc(t('settingUseDefaultSourceDesc'))
      .addToggle((toggle) =>
        toggle.setValue(this.plugin.settings.useDefaultAudioSource).onChange(async (value) => {
          this.plugin.settings.useDefaultAudioSource = value;
          await this.plugin.saveSettings();
          await populateDefaultSourceDropdown(value);
        }),
      );
    
    let defaultSourceDropdown: any = null;
    const defaultSourceSetting = new Setting(containerEl);

    const populateDefaultSourceDropdown = async (enabled: boolean) => {
      if (!defaultSourceDropdown) return;

      defaultSourceDropdown.selectEl.empty();

      if (!enabled) {
        defaultSourceDropdown.addOption('', t('settingDefaultSourceDisabled'));
        defaultSourceDropdown.setValue('');
        defaultSourceDropdown.setDisabled(true);
        defaultSourceSetting.settingEl.addClass('stt-setting-disabled');
        return;
      }

      defaultSourceSetting.settingEl.removeClass('stt-setting-disabled');
      defaultSourceDropdown.addOption('', t('settingDefaultSourceLoading'));
      defaultSourceDropdown.setDisabled(true);

      try {
        const devices = await navigator.mediaDevices?.enumerateDevices();
        const audioInputs = devices ? devices.filter((d) => d.kind === 'audioinput') : [];
        defaultSourceDropdown.selectEl.empty();

        if (audioInputs.length === 0) {
          defaultSourceDropdown.addOption('', t('settingDefaultSourceNone'));
          defaultSourceDropdown.setDisabled(true);
          return;
        }

        let found = false;
        audioInputs.forEach((device, index) => {
          const label = device.label || `Microphone ${index + 1}`;
          defaultSourceDropdown.addOption(device.deviceId, label);
          if (device.deviceId === this.plugin.settings.defaultAudioSourceId) {
            found = true;
          }
        });

        defaultSourceDropdown.setDisabled(false);

        if (found) {
          defaultSourceDropdown.setValue(this.plugin.settings.defaultAudioSourceId);
        } else if (audioInputs.length > 0) {
          const firstId = audioInputs[0].deviceId;
          defaultSourceDropdown.setValue(firstId);
          this.plugin.settings.defaultAudioSourceId = firstId;
          void this.plugin.saveSettings();
        }
      } catch (err) {
        console.error('Speech-to-Text: Erro ao listar dispositivos nas configurações:', err);
        defaultSourceDropdown.selectEl.empty();
        defaultSourceDropdown.addOption('', t('settingDefaultSourceNone'));
        defaultSourceDropdown.setDisabled(true);
      }
    };

    defaultSourceSetting
      .setName(t('settingDefaultSourceName'))
      .setDesc(t('settingDefaultSourceDesc'))
      .addDropdown((dropdown) => {
        defaultSourceDropdown = dropdown;
        dropdown.onChange(async (val) => {
          if (this.plugin.settings.useDefaultAudioSource && val) {
            this.plugin.settings.defaultAudioSourceId = val;
            await this.plugin.saveSettings();
          }
        });
        void populateDefaultSourceDropdown(this.plugin.settings.useDefaultAudioSource);
      });

    new Setting(containerEl)
      .setName(t('settingPresetsName'))
      .setDesc(t('settingPresetsDesc'))
      .addDropdown((dropdown) => {
        dropdown.addOption('custom', t('presetCustom'));
        PROVIDER_PRESETS.forEach((preset) => {
          dropdown.addOption(preset.id, preset.name);
        });
        const activePreset = this.plugin.settings.localWhisperManaged
          ? PROVIDER_PRESETS.find((p) => p.id === 'whisper_cpp_managed')
          : PROVIDER_PRESETS.find((p) => {
              if (p.config.localWhisperManaged) return false;
              const mode = p.config.connectionMode || 'http';
              if ((this.plugin.settings.connectionMode || 'http') !== mode) return false;
              if (mode === 'websocket') {
                return Boolean(
                  p.config.wsEndpointUrl &&
                    this.plugin.settings.wsEndpointUrl === p.config.wsEndpointUrl,
                );
              }
              return Boolean(
                p.config.endpointUrl && this.plugin.settings.endpointUrl === p.config.endpointUrl,
              );
            });
        dropdown.setValue(activePreset?.id ?? 'custom');
        dropdown.onChange(async (value) => {
          const preset = PROVIDER_PRESETS.find((p) => p.id === value);
          if (preset) {
            Object.assign(this.plugin.settings, preset.config);
            await this.plugin.saveSettings();
            new Notice(t('presetAppliedNotice', { name: preset.name }), 4000);
            this.display();
          }
        });
      });

    if (this.plugin.settings.localWhisperManaged) {
      containerEl.createEl('h3', { text: t('localWhisperSectionTitle') });

      const vaultBasePath = (this.app.vault.adapter as any)?.getBasePath?.() || '';
      const pluginDir = vaultBasePath
        ? getPluginDataDir(vaultBasePath, this.plugin.manifest.id)
        : '';
      const detectedExe = pluginDir
        ? findWhisperServerExecutable(getManagedBinDir(pluginDir))
        : null;
      const currentExe = this.plugin.settings.localWhisperServerPath || detectedExe || '';

      const engineSetting = new Setting(containerEl)
        .setName(t('localWhisperEngineStatusName'))
        .setDesc(
          currentExe
            ? t('localWhisperEngineInstalled', { path: currentExe })
            : t('localWhisperEngineNotInstalled'),
        );

      engineSetting.addButton((button) => {
        button
          .setButtonText(t('localWhisperInstallBtn'))
          .setCta()
          .onClick(async () => {
            if (!pluginDir) {
              new Notice(t('localWhisperInstallError', { error: 'Vault path unavailable' }), 6000);
              return;
            }
            button.setDisabled(true);
            button.setButtonText(t('localWhisperInstallingBtn'));
            try {
              const exePath = await installWhisperServer(
                pluginDir,
                (progress) => {
                  if (progress.percent !== null) {
                    engineSetting.setDesc(`Downloading whisper-server... ${progress.percent}%`);
                  }
                },
                (statusMsg) => {
                  engineSetting.setDesc(statusMsg);
                },
              );
              this.plugin.settings.localWhisperServerPath = exePath;
              await this.plugin.saveSettings();
              new Notice(t('localWhisperInstallSuccess'), 5000);
              this.display();
            } catch (err: any) {
              const msg = err?.message || String(err);
              new Notice(t('localWhisperInstallError', { error: msg }), 7000);
              engineSetting.setDesc(t('localWhisperInstallError', { error: msg }));
              button.setDisabled(false);
              button.setButtonText(t('localWhisperInstallBtn'));
            }
          });
      });

      containerEl.createEl('h4', { text: t('localWhisperModelsTitle') });

      for (const model of WHISPER_MODELS) {
        const modelPath = pluginDir ? getModelFilePath(pluginDir, model) : '';
        const isInstalled =
          Boolean(modelPath) &&
          (() => {
            try {
              // eslint-disable-next-line @typescript-eslint/no-var-requires
              return require('fs').existsSync(modelPath);
            } catch {
              return false;
            }
          })();
        const isActive =
          isInstalled && this.plugin.settings.localWhisperModelPath === modelPath;

        const statusLabel = isActive
          ? t('localWhisperModelActive')
          : isInstalled
            ? t('localWhisperModelInstalled')
            : t('localWhisperModelNotInstalled');

        const modelSetting = new Setting(containerEl)
          .setName(`${model.label} (${model.sizeLabel})`)
          .setDesc(statusLabel);

        if (isInstalled) {
          if (!isActive) {
            modelSetting.addButton((button) =>
              button.setButtonText(t('localWhisperModelUseBtn')).onClick(async () => {
                this.plugin.settings.localWhisperModelPath = modelPath;
                await this.plugin.saveSettings();
                this.display();
              }),
            );
          }
          modelSetting.addButton((button) =>
            button.setButtonText(t('localWhisperModelDeleteBtn')).onClick(async () => {
              if (!pluginDir) return;
              deleteInstalledModel(pluginDir, model);
              if (this.plugin.settings.localWhisperModelPath === modelPath) {
                this.plugin.settings.localWhisperModelPath = '';
                await this.plugin.saveSettings();
              }
              new Notice(t('localWhisperModelDeletedNotice', { name: model.id }), 3500);
              this.display();
            }),
          );
        } else {
          modelSetting.addButton((button) =>
            button.setButtonText(t('localWhisperModelDownloadBtn')).onClick(async () => {
              if (!pluginDir) {
                new Notice(t('localWhisperModelError', { error: 'Vault path unavailable' }), 6000);
                return;
              }
              button.setDisabled(true);
              try {
                const downloadedPath = await downloadModel(pluginDir, model, (progress) => {
                  if (progress.percent !== null) {
                    modelSetting.setDesc(`Downloading... ${progress.percent}%`);
                  }
                });
                this.plugin.settings.localWhisperModelPath = downloadedPath;
                await this.plugin.saveSettings();
                new Notice(t('localWhisperModelDownloadedNotice', { name: model.id }), 5000);
                this.display();
              } catch (err: any) {
                const msg = err?.message || String(err);
                new Notice(t('localWhisperModelError', { error: msg }), 7000);
                modelSetting.setDesc(t('localWhisperModelError', { error: msg }));
                button.setDisabled(false);
              }
            }),
          );
        }
      }

      new Setting(containerEl)
        .setName(t('localWhisperServerPathName'))
        .setDesc(t('localWhisperServerPathDesc'))
        .addText((text) =>
          text
            .setPlaceholder('C:\\whisper\\whisper-server.exe')
            .setValue(this.plugin.settings.localWhisperServerPath)
            .onChange(async (value) => {
              this.plugin.settings.localWhisperServerPath = value.trim();
              await this.plugin.saveSettings();
            }),
        );

      new Setting(containerEl)
        .setName(t('localWhisperModelPathName'))
        .setDesc(t('localWhisperModelPathDesc'))
        .addText((text) =>
          text
            .setPlaceholder('C:\\whisper\\models\\ggml-base-q5_1.bin')
            .setValue(this.plugin.settings.localWhisperModelPath)
            .onChange(async (value) => {
              this.plugin.settings.localWhisperModelPath = value.trim();
              await this.plugin.saveSettings();
            }),
        );

      new Setting(containerEl)
        .setName(t('localWhisperPortName'))
        .setDesc(t('localWhisperPortDesc'))
        .addText((text) =>
          text
            .setPlaceholder('8080')
            .setValue(String(this.plugin.settings.localWhisperPort || 8080))
            .onChange(async (value) => {
              const parsed = parseInt(value.trim(), 10);
              const port = Number.isFinite(parsed) && parsed > 0 ? parsed : 8080;
              this.plugin.settings.localWhisperPort = port;
              this.plugin.settings.endpointUrl = `http://127.0.0.1:${port}/inference`;
              await this.plugin.saveSettings();
            }),
        );

      new Setting(containerEl)
        .setName(t('localWhisperThreadsName'))
        .setDesc(t('localWhisperThreadsDesc'))
        .addText((text) =>
          text
            .setPlaceholder('4')
            .setValue(String(this.plugin.settings.localWhisperThreads || 4))
            .onChange(async (value) => {
              const parsed = parseInt(value.trim(), 10);
              this.plugin.settings.localWhisperThreads =
                Number.isFinite(parsed) && parsed > 0 ? parsed : 4;
              await this.plugin.saveSettings();
            }),
        );
    }

    new Setting(containerEl)
      .setName(t('settingModeName'))
      .setDesc(t('settingModeDesc'))
      .addDropdown((dropdown) =>
        dropdown
          .addOption('http', t('settingModeHttp'))
          .addOption('websocket', t('settingModeWs'))
          .setValue(this.plugin.settings.connectionMode || 'http')
          .onChange(async (value) => {
            this.plugin.settings.connectionMode = value === 'websocket' ? 'websocket' : 'http';
            await this.plugin.saveSettings();
            this.display(); // Redesenha para exibir/ocultar campos específicos
          }),
      );

    if (this.plugin.settings.connectionMode === 'websocket') {
      new Setting(containerEl)
        .setName(t('settingWsEndpointName'))
        .setDesc(t('settingWsEndpointDesc'))
        .addText((text) =>
          text
            .setPlaceholder('wss://api.deepgram.com/v1/listen?model=nova-2')
            .setValue(this.plugin.settings.wsEndpointUrl)
            .onChange(async (value) => {
              this.plugin.settings.wsEndpointUrl = value.trim();
              await this.plugin.saveSettings();
            }),
        );
    } else {
      new Setting(containerEl)
        .setName(t('settingEndpointName'))
        .setDesc(t('settingEndpointDesc'))
        .addText((text) =>
          text
            .setPlaceholder('https://my-api.stt/transcribe')
            .setValue(this.plugin.settings.endpointUrl)
            .onChange(async (value) => {
              this.plugin.settings.endpointUrl = value.trim();
              await this.plugin.saveSettings();
            }),
        );
    }

    const apiKeySetting = new Setting(containerEl)
      .setName(t('settingApiKeyName'))
      .setDesc(t('settingApiKeyDesc'));

    let isPasswordVisible = false;
    let apiKeyInputEl: HTMLInputElement | null = null;

    apiKeySetting.addText((text) => {
      apiKeyInputEl = text.inputEl;
      apiKeyInputEl.type = 'password';
      text
        .setPlaceholder('api-key')
        .setValue(this.plugin.settings.apiKey)
        .onChange(async (value) => {
          this.plugin.settings.apiKey = value.trim();
          await this.plugin.saveSettings();
        });
    });

    apiKeySetting.addExtraButton((button) => {
      button
        .setIcon('eye')
        .setTooltip(t('showApiKey'))
        .onClick(() => {
          isPasswordVisible = !isPasswordVisible;
          if (apiKeyInputEl) {
            apiKeyInputEl.type = isPasswordVisible ? 'text' : 'password';
          }
          button.setIcon(isPasswordVisible ? 'eye-off' : 'eye');
          button.setTooltip(isPasswordVisible ? t('hideApiKey') : t('showApiKey'));
        });
    });

    new Setting(containerEl)
      .setName(t('testSettingName'))
      .setDesc(t('testSettingDesc'))
      .addButton((button) => {
        button
          .setButtonText(t('testButton'))
          .setCta()
          .onClick(async () => {
            button.setDisabled(true);
            button.setButtonText(t('testButtonTesting'));
            try {
              const res = await this.plugin.testEndpointConnection();
              new Notice(res.message, 6000);
            } catch (error: any) {
              const errorMsg = error?.message || String(error);
              new Notice(t('testFailed', { error: errorMsg }), 8000);
            } finally {
              button.setDisabled(false);
              button.setButtonText(t('testButton'));
            }
          });
      });

    const modelSetting = new Setting(containerEl)
      .setName(t('settingModelName'))
      .setDesc(t('settingModelDesc'));

    let modelDropdown: any = null;
    let modelInputEl: HTMLInputElement | null = null;
    let cachedModels: string[] = [];
    let isManualModelMode = false;

    const applyModelFieldMode = () => {
      if (modelDropdown?.selectEl) {
        modelDropdown.selectEl.style.display = isManualModelMode ? 'none' : '';
      }
      if (modelInputEl) {
        modelInputEl.style.display = isManualModelMode ? '' : 'none';
        if (isManualModelMode) {
          modelInputEl.value = this.plugin.settings.model;
          modelInputEl.focus();
        }
      }
    };

    const syncModelDropdownOptions = (models: string[]) => {
      if (!modelDropdown) return;
      modelDropdown.selectEl.empty();
      const current = this.plugin.settings.model;
      if (models.length === 0) {
        if (current) {
          modelDropdown.addOption(current, current);
          modelDropdown.setValue(current);
        } else {
          modelDropdown.addOption('', '—');
          modelDropdown.setValue('');
        }
        return;
      }
      if (current && !models.includes(current)) {
        modelDropdown.addOption(current, current);
      }
      models.forEach((m) => modelDropdown.addOption(m, m));
      modelDropdown.setValue(current || models[0]);
    };

    const loadModels = async (showNotice = false) => {
      try {
        const models = await fetchAvailableModels(this.plugin.settings);
        cachedModels = models;
        syncModelDropdownOptions(models);
        if (showNotice) {
          if (models.length > 0) {
            new Notice(`${models.length} model(s) loaded.`, 4000);
          } else {
            new Notice('No models returned by provider.', 4000);
          }
        }
      } catch (err: any) {
        console.warn('Speech-to-Text: Falha ao carregar modelos:', err);
        if (showNotice) {
          new Notice(`Failed to load models: ${err?.message || String(err)}`, 6000);
        }
      }
    };

    modelSetting.addExtraButton((button) => {
      button
        .setIcon('refresh-cw')
        .setTooltip('Refresh model list')
        .onClick(async () => {
          button.setDisabled(true);
          try {
            await loadModels(true);
          } finally {
            button.setDisabled(false);
          }
        });
    });

    modelSetting.addExtraButton((button) => {
      button
        .setIcon('pencil')
        .setTooltip('Edit model manually')
        .onClick(() => {
          isManualModelMode = !isManualModelMode;
          button.setIcon(isManualModelMode ? 'list' : 'pencil');
          button.setTooltip(isManualModelMode ? 'Select from model list' : 'Edit model manually');
          if (!isManualModelMode) {
            syncModelDropdownOptions(cachedModels);
          }
          applyModelFieldMode();
        });
    });

    modelSetting.addDropdown((dropdown) => {
      modelDropdown = dropdown;
      syncModelDropdownOptions(cachedModels);
      dropdown.onChange(async (value) => {
        if (!value) return;
        this.plugin.settings.model = value;
        if (modelInputEl) {
          modelInputEl.value = value;
        }
        await this.plugin.saveSettings();
      });
    });

    modelSetting.addText((text) => {
      modelInputEl = text.inputEl;
      text
        .setPlaceholder('whisper-large-v3')
        .setValue(this.plugin.settings.model)
        .onChange(async (value) => {
          this.plugin.settings.model = value.trim();
          await this.plugin.saveSettings();
        });
    });

    applyModelFieldMode();

    const activeEndpoint =
      this.plugin.settings.connectionMode === 'websocket'
        ? this.plugin.settings.wsEndpointUrl
        : this.plugin.settings.endpointUrl;
    const isLocalOrDeepgram =
      activeEndpoint.includes('localhost') ||
      activeEndpoint.includes('127.0.0.1') ||
      activeEndpoint.includes('deepgram.com');
    if (activeEndpoint && (this.plugin.settings.apiKey || isLocalOrDeepgram)) {
      void loadModels(false);
    }

    new Setting(containerEl)
      .setName(t('settingLanguageName'))
      .setDesc(t('settingLanguageDesc'))
      .addText((text) =>
        text
          .setPlaceholder('pt')
          .setValue(this.plugin.settings.language)
          .onChange(async (value) => {
            this.plugin.settings.language = value.trim();
            await this.plugin.saveSettings();
          }),
      );

    new Setting(containerEl)
      .setName(t('settingFormDataName'))
      .setDesc(t('settingFormDataDesc'))
      .addToggle((toggle) =>
        toggle.setValue(this.plugin.settings.useFormData).onChange(async (value) => {
          this.plugin.settings.useFormData = value;
          await this.plugin.saveSettings();
        }),
      );

    new Setting(containerEl)
      .setName(t('settingFileFieldName'))
      .setDesc(t('settingFileFieldDesc'))
      .addText((text) =>
        text
          .setPlaceholder('file')
          .setValue(this.plugin.settings.fileField)
          .onChange(async (value) => {
            this.plugin.settings.fileField = value || 'file';
            await this.plugin.saveSettings();
          }),
      );

    new Setting(containerEl)
      .setName(t('settingTextFieldName'))
      .setDesc(t('settingTextFieldDesc'))
      .addText((text) =>
        text
          .setPlaceholder('text')
          .setValue(this.plugin.settings.textField)
          .onChange(async (value) => {
            this.plugin.settings.textField = value || 'text';
            await this.plugin.saveSettings();
          }),
      );

    new Setting(containerEl)
      .setName(t('settingChunkName'))
      .setDesc(t('settingChunkDesc'))
      .addText((text) =>
        text
          .setPlaceholder('4000')
          .setValue(String(this.plugin.settings.chunkMs))
          .onChange(async (value) => {
            const num = Number(value);
            this.plugin.settings.chunkMs = Number.isFinite(num) && num > 500 ? num : 4000;
            await this.plugin.saveSettings();
            this.plugin.applyTuningSettings();
          }),
      );

    new Setting(containerEl)
      .setName(t('settingVadName'))
      .setDesc(t('settingVadDesc'))
      .addToggle((toggle) =>
        toggle.setValue(this.plugin.settings.enableVad).onChange(async (value) => {
          this.plugin.settings.enableVad = value;
          await this.plugin.saveSettings();
        }),
      );

    new Setting(containerEl)
      .setName(t('settingSilenceName'))
      .setDesc(t('settingSilenceDesc'))
      .addText((text) =>
        text
          .setPlaceholder('0.0015')
          .setValue(String(this.plugin.settings.silenceThreshold))
          .onChange(async (value) => {
            const num = Number(value);
            this.plugin.settings.silenceThreshold = Number.isFinite(num) && num >= 0 ? num : 0.0015;
            await this.plugin.saveSettings();
            this.plugin.applyTuningSettings();
          }),
      );

    new Setting(containerEl)
      .setName(t('settingBufferName'))
      .setDesc(t('settingBufferDesc'))
      .addText((text) =>
        text
          .setPlaceholder('12')
          .setValue(String(this.plugin.settings.maxBufferedChunks))
          .onChange(async (value) => {
            const num = Number(value);
            this.plugin.settings.maxBufferedChunks =
              Number.isFinite(num) && num > 0 ? Math.round(num) : 12;
            await this.plugin.saveSettings();
            this.plugin.applyTuningSettings();
          }),
      );

    new Setting(containerEl)
      .setName(t('settingInactivityName'))
      .setDesc(t('settingInactivityDesc'))
      .addText((text) =>
        text
          .setPlaceholder('0')
          .setValue(String(this.plugin.settings.inactivityTimeoutMs / 1000))
          .onChange(async (value) => {
            const numSeconds = Number(value);
            this.plugin.settings.inactivityTimeoutMs =
              Number.isFinite(numSeconds) && numSeconds >= 0 ? Math.round(numSeconds * 1000) : 0;
            await this.plugin.saveSettings();
            this.plugin.applyTuningSettings();
          }),
      );

    new Setting(containerEl)
      .setName(t('settingTimeoutName'))
      .setDesc(t('settingTimeoutDesc'))
      .addText((text) =>
        text
          .setPlaceholder('15000')
          .setValue(String(this.plugin.settings.requestTimeoutMs ?? 15000))
          .onChange(async (value) => {
            const num = Number(value);
            this.plugin.settings.requestTimeoutMs =
              Number.isFinite(num) && num >= 0 ? Math.round(num) : 15000;
            await this.plugin.saveSettings();
          }),
      );

    new Setting(containerEl)
      .setName(t('settingRepeatsName'))
      .setDesc(t('settingRepeatsDesc'))
      .addText((text) =>
        text
          .setPlaceholder('2')
          .setValue(String(this.plugin.settings.maxConsecutiveWordRepeats))
          .onChange(async (value) => {
            const num = Number(value);
            this.plugin.settings.maxConsecutiveWordRepeats =
              Number.isFinite(num) && num >= 1 ? Math.round(num) : 2;
            await this.plugin.saveSettings();
            this.plugin.applyTuningSettings();
          }),
      );
    new Setting(containerEl)
      .setName(t('settingPunctuationName'))
      .setDesc(t('settingPunctuationDesc'))
      .addToggle((toggle) =>
        toggle.setValue(this.plugin.settings.enablePunctuationCommands).onChange(async (value) => {
          this.plugin.settings.enablePunctuationCommands = value;
          await this.plugin.saveSettings();
        }),
      );

    new Setting(containerEl)
      .setName(t('settingCapitalizeName'))
      .setDesc(t('settingCapitalizeDesc'))
      .addToggle((toggle) =>
        toggle.setValue(this.plugin.settings.autoCapitalize).onChange(async (value) => {
          this.plugin.settings.autoCapitalize = value;
          await this.plugin.saveSettings();
        }),
      );
  }
}

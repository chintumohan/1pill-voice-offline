import { contextBridge, ipcRenderer } from 'electron';

export type VoiceWorkerStatus = 'starting' | 'online' | 'unavailable' | 'offline';

export interface DesktopRuntimeInfo {
  apiBaseUrl: string;
  appVersion: string;
  dataDir: string;
  voiceWorkerUrl?: string | null;
  voiceWorkerStatus?: VoiceWorkerStatus;
}

export interface ApiStatusPayload {
  status: 'online' | 'offline';
  code?: number | null;
  signal?: string | null;
}

export interface VoiceStatusPayload {
  status: VoiceWorkerStatus;
  url?: string | null;
  code?: number | null;
  signal?: string | null;
}

export interface DesktopBridge {
  isElectron: true;
  platform: NodeJS.Platform;
  getRuntimeInfo: () => Promise<DesktopRuntimeInfo>;
  onApiStatusChange: (callback: (payload: ApiStatusPayload) => void) => () => void;
  onVoiceStatusChange: (callback: (payload: VoiceStatusPayload) => void) => () => void;
}

const desktopBridge: DesktopBridge = {
  isElectron: true,
  platform: process.platform,
  getRuntimeInfo: () =>
    ipcRenderer.invoke('desktop:get-runtime-info') as Promise<DesktopRuntimeInfo>,
  onApiStatusChange: (callback) => {
    const listener = (
      _event: Electron.IpcRendererEvent,
      payload: ApiStatusPayload,
    ) => {
      callback(payload);
    };
    ipcRenderer.on('desktop:api-status', listener);
    return () => {
      ipcRenderer.removeListener('desktop:api-status', listener);
    };
  },
  onVoiceStatusChange: (callback) => {
    const listener = (
      _event: Electron.IpcRendererEvent,
      payload: VoiceStatusPayload,
    ) => {
      callback(payload);
    };
    ipcRenderer.on('desktop:voice-status', listener);
    return () => {
      ipcRenderer.removeListener('desktop:voice-status', listener);
    };
  },
};

contextBridge.exposeInMainWorld('desktopBridge', desktopBridge);

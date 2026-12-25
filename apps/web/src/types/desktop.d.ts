export type DesktopVoiceWorkerStatus =
  | 'starting'
  | 'online'
  | 'unavailable'
  | 'offline';

export interface DesktopRuntimeInfo {
  apiBaseUrl: string;
  appVersion: string;
  dataDir?: string;
  voiceWorkerUrl?: string | null;
  voiceWorkerStatus?: DesktopVoiceWorkerStatus;
}

export interface DesktopBridge {
  isElectron: true;
  platform: string;
  getRuntimeInfo: () => Promise<DesktopRuntimeInfo>;
  onApiStatusChange?: (
    callback: (payload: {
      status: 'online' | 'offline';
      code?: number | null;
      signal?: string | null;
    }) => void,
  ) => () => void;
  onVoiceStatusChange?: (
    callback: (payload: {
      status: DesktopVoiceWorkerStatus;
      url?: string | null;
      code?: number | null;
      signal?: string | null;
    }) => void,
  ) => () => void;
}

declare global {
  interface Window {
    desktopBridge?: DesktopBridge;
  }
}

export {};

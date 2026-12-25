import type {
  ApiErrorResponse,
  BillItemDto,
  BillStatus,
  BillWithItemsDto,
  DistributorTemplateDto,
  MedicineWithStockDto,
  PaymentMode,
  StockImportColumnMapping,
  StockImportConfirmItem,
  StockImportConfirmResponse,
  StockImportParseResponse,
  StockImportPreviewRow,
  UnitType,
  UserDto,
  VoiceAliasDto,
  VoiceAliasUpsertRequest,
  VoiceCommandResponse,
  VoiceDeviceDto,
  VoiceStatusResponse,
  VoiceWorkerState,
} from '@1pill/shared';

const TOKEN_STORAGE_KEY = '1pill_auth_token';

export class ApiError extends Error {
  readonly status: number;
  readonly code: string;
  readonly details?: unknown;

  constructor(status: number, code: string, message: string, details?: unknown) {
    super(message);
    this.name = 'ApiError';
    this.status = status;
    this.code = code;
    this.details = details;
  }
}

export function getAuthToken(): string | null {
  try {
    return window.sessionStorage.getItem(TOKEN_STORAGE_KEY);
  } catch {
    return null;
  }
}

export function setAuthToken(token: string): void {
  window.sessionStorage.setItem(TOKEN_STORAGE_KEY, token);
}

export function clearAuthToken(): void {
  try {
    window.sessionStorage.removeItem(TOKEN_STORAGE_KEY);
  } catch {
    // Ignore storage errors on cleanup
  }
}

export function formatInr(amount: number): string {
  const safe = Number.isFinite(amount) ? amount : 0;
  return `₹${safe.toFixed(2)}`;
}

interface RequestOptions extends RequestInit {
  skipAuth?: boolean;
}

async function apiRequest<T>(path: string, options: RequestOptions = {}): Promise<T> {
  const { skipAuth = false, headers: customHeaders, body, ...rest } = options;
  const headers = new Headers(customHeaders);
  headers.set('Accept', 'application/json');

  if (body !== undefined && !(body instanceof FormData) && !headers.has('Content-Type')) {
    headers.set('Content-Type', 'application/json');
  }

  if (!skipAuth) {
    const token = getAuthToken();
    if (token) {
      headers.set('Authorization', `Bearer ${token}`);
    }
  }

  const response = await fetch(path, {
    ...rest,
    body,
    headers,
  });

  const rawText = await response.text();
  let parsed: unknown = null;
  if (rawText.trim().length > 0) {
    try {
      parsed = JSON.parse(rawText);
    } catch {
      parsed = null;
    }
  }

  if (!response.ok) {
    const errBody = parsed as Partial<ApiErrorResponse> | { error?: string; message?: string } | null;
    if (errBody && typeof errBody.error === 'object' && errBody.error !== null) {
      throw new ApiError(
        response.status,
        errBody.error.code || 'API_ERROR',
        errBody.error.message || `Request failed with status ${response.status}`,
        errBody.error.details,
      );
    }
    const fallbackCode =
      errBody && typeof errBody.error === 'string' ? errBody.error : 'API_ERROR';
    const fallbackMsg =
      errBody && typeof (errBody as { message?: unknown }).message === 'string'
        ? (errBody as { message: string }).message
        : `Request failed with status ${response.status}`;
    throw new ApiError(response.status, fallbackCode, fallbackMsg);
  }

  return parsed as T;
}

export interface HealthResponse {
  ok: boolean;
  status: string;
  db?: string;
  seeded?: boolean;
  dbPath?: string;
}

export interface LoginResponse {
  token: string;
  user: UserDto;
}

export interface MeResponse {
  user: UserDto;
}

export interface MedicinesSearchResponse {
  medicines: MedicineWithStockDto[];
}

export interface DraftBillResponse {
  draft: BillWithItemsDto | null;
}

export interface AddDraftItemPayload {
  medicineId: number;
  qty: number;
  unitType: UnitType;
  batchId?: number;
  allowSplit?: boolean;
  voiceSpokenText?: string;
}

export interface AddDraftItemResponse {
  draft: BillWithItemsDto;
  addedItems: BillItemDto[];
}

export interface UpdateDraftItemPayload {
  qty?: number;
  unitType?: UnitType;
}

export interface MutateDraftResponse {
  draft: BillWithItemsDto;
}

export interface ClearDraftResponse {
  ok: boolean;
  draft: null;
}

export interface FinalizeDraftPayload {
  status: 'PAID' | 'UDHAAR';
  paymentMode?: PaymentMode;
  customerId?: number;
  discountAmount?: number;
}

export interface SettingsResponse {
  settings: Record<string, unknown>;
}

export interface VoiceDevicesResponse {
  workerAvailable: boolean;
  devices: VoiceDeviceDto[];
}

export interface TestSpeakerDuckingResponse {
  ok: boolean;
  workerAvailable: boolean;
  ducked: boolean;
  duckedSessions: number;
  restored: boolean;
  fallbackReason?: string | null;
}

export interface VoiceListenResponse {
  ok: boolean;
  workerAvailable: boolean;
  state: VoiceWorkerState;
}

export const apiClient = {
  getHealth(signal?: AbortSignal): Promise<HealthResponse> {
    return apiRequest<HealthResponse>('/api/health', { skipAuth: true, signal });
  },

  login(username: string, pin: string): Promise<LoginResponse> {
    return apiRequest<LoginResponse>('/api/auth/login', {
      method: 'POST',
      skipAuth: true,
      body: JSON.stringify({ username, pin }),
    });
  },

  getMe(signal?: AbortSignal): Promise<MeResponse> {
    return apiRequest<MeResponse>('/api/auth/me', { signal });
  },

  logout(): Promise<{ ok: boolean }> {
    return apiRequest<{ ok: boolean }>('/api/auth/logout', { method: 'POST' });
  },

  searchMedicines(query: string, signal?: AbortSignal): Promise<MedicinesSearchResponse> {
    const params = new URLSearchParams();
    params.set('q', query);
    params.set('includeExpired', 'false');
    return apiRequest<MedicinesSearchResponse>(`/api/medicines?${params.toString()}`, { signal });
  },

  getDraftBill(signal?: AbortSignal): Promise<DraftBillResponse> {
    return apiRequest<DraftBillResponse>('/api/bills/draft', { signal });
  },

  addDraftItem(payload: AddDraftItemPayload): Promise<AddDraftItemResponse> {
    return apiRequest<AddDraftItemResponse>('/api/bills/draft/items', {
      method: 'POST',
      body: JSON.stringify(payload),
    });
  },

  updateDraftItem(itemId: number, payload: UpdateDraftItemPayload): Promise<MutateDraftResponse> {
    return apiRequest<MutateDraftResponse>(`/api/bills/draft/items/${itemId}`, {
      method: 'PATCH',
      body: JSON.stringify(payload),
    });
  },

  removeDraftItem(itemId: number): Promise<MutateDraftResponse> {
    return apiRequest<MutateDraftResponse>(`/api/bills/draft/items/${itemId}`, {
      method: 'DELETE',
    });
  },

  clearDraftBill(): Promise<ClearDraftResponse> {
    return apiRequest<ClearDraftResponse>('/api/bills/draft', {
      method: 'DELETE',
    });
  },

  holdDraftBill(): Promise<{ bill: BillWithItemsDto }> {
    return apiRequest<{ bill: BillWithItemsDto }>('/api/bills/draft/hold', {
      method: 'POST',
    });
  },

  listBills(
    status?: BillStatus,
    limit?: number,
    signal?: AbortSignal,
  ): Promise<{ bills: BillWithItemsDto[] }> {
    const params = new URLSearchParams();
    if (status) {
      params.set('status', status);
    }
    if (typeof limit === 'number' && Number.isInteger(limit) && limit > 0) {
      params.set('limit', String(limit));
    }
    const qs = params.toString();
    return apiRequest<{ bills: BillWithItemsDto[] }>(
      qs ? `/api/bills?${qs}` : '/api/bills',
      { signal },
    );
  },

  resumeHeldBill(billId: number): Promise<MutateDraftResponse> {
    return apiRequest<MutateDraftResponse>(`/api/bills/${billId}/resume`, {
      method: 'POST',
    });
  },

  finalizeDraftBill(payload: FinalizeDraftPayload): Promise<{ bill: BillWithItemsDto }> {
    return apiRequest<{ bill: BillWithItemsDto }>('/api/bills/draft/finalize', {
      method: 'POST',
      body: JSON.stringify(payload),
    });
  },

  getSettings(signal?: AbortSignal): Promise<SettingsResponse> {
    return apiRequest<SettingsResponse>('/api/settings', { signal });
  },

  updateSettings(patch: Record<string, unknown>): Promise<SettingsResponse> {
    return apiRequest<SettingsResponse>('/api/settings', {
      method: 'PATCH',
      body: JSON.stringify(patch),
    });
  },

  getVoiceStatus(signal?: AbortSignal): Promise<VoiceStatusResponse> {
    return apiRequest<VoiceStatusResponse>('/api/voice/status', { signal });
  },

  getVoiceDevices(signal?: AbortSignal): Promise<VoiceDevicesResponse> {
    return apiRequest<VoiceDevicesResponse>('/api/voice/devices', { signal });
  },

  sendVoiceCommand(
    transcript: string,
    allowSplit?: boolean,
  ): Promise<VoiceCommandResponse> {
    return apiRequest<VoiceCommandResponse>('/api/voice/command', {
      method: 'POST',
      body: JSON.stringify({ transcript, allowSplit: allowSplit === true }),
    });
  },

  testSpeakerDucking(message?: string): Promise<TestSpeakerDuckingResponse> {
    return apiRequest<TestSpeakerDuckingResponse>('/api/voice/test-speaker-ducking', {
      method: 'POST',
      body: JSON.stringify(message ? { message } : {}),
    });
  },

  learnVoiceAlias(
    payload: VoiceAliasUpsertRequest,
  ): Promise<{ alias: VoiceAliasDto }> {
    return apiRequest<{ alias: VoiceAliasDto }>('/api/voice/aliases', {
      method: 'POST',
      body: JSON.stringify(payload),
    });
  },

  setVoiceListening(active: boolean): Promise<VoiceListenResponse> {
    return apiRequest<VoiceListenResponse>('/api/voice/listen', {
      method: 'POST',
      body: JSON.stringify({ active }),
    });
  },

  getVoiceModelStatus(
    model?: string,
    signal?: AbortSignal,
  ): Promise<{ workerAvailable: boolean; model: string; downloaded: boolean; downloadDir?: string }> {
    const qs = model ? `?model=${encodeURIComponent(model)}` : '';
    return apiRequest(`/api/voice/models/status${qs}`, { signal });
  },

  downloadVoiceModel(
    model?: string,
  ): Promise<{ ok: boolean; workerAvailable: boolean; model: string; downloaded: boolean; message: string }> {
    return apiRequest('/api/voice/models/download', {
      method: 'POST',
      body: JSON.stringify(model ? { model } : {}),
    });
  },

  listDistributorTemplates(): Promise<{ templates: DistributorTemplateDto[] }> {
    return apiRequest<{ templates: DistributorTemplateDto[] }>('/api/stock-import/templates');
  },

  saveDistributorTemplate(payload: {
    distributorName: string;
    fileFormat?: 'CSV' | 'XLSX' | 'TSV';
    columnMapping: StockImportColumnMapping;
  }): Promise<{ template: DistributorTemplateDto }> {
    return apiRequest<{ template: DistributorTemplateDto }>('/api/stock-import/templates', {
      method: 'POST',
      body: JSON.stringify(payload),
    });
  },

  parseStockImportFile(file: File): Promise<StockImportParseResponse> {
    const formData = new FormData();
    formData.append('file', file);
    return apiRequest<StockImportParseResponse>('/api/stock-import/parse', {
      method: 'POST',
      body: formData,
    });
  },

  previewStockImport(
    rawRows: Record<string, string>[],
    mapping: StockImportColumnMapping,
  ): Promise<{ rows: StockImportPreviewRow[] }> {
    return apiRequest<{ rows: StockImportPreviewRow[] }>('/api/stock-import/preview', {
      method: 'POST',
      body: JSON.stringify({ rawRows, mapping }),
    });
  },

  confirmStockImport(
    items: StockImportConfirmItem[],
  ): Promise<StockImportConfirmResponse> {
    return apiRequest<StockImportConfirmResponse>('/api/stock-import/confirm', {
      method: 'POST',
      body: JSON.stringify({ items }),
    });
  },
};

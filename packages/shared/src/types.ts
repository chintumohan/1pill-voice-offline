export type UserRole = 'ADMIN' | 'PHARMACIST' | 'CASHIER';

export type UnitType = 'STRIP' | 'TABLET' | 'UNIT';

export type BillStatus = 'DRAFT' | 'HELD' | 'PAID' | 'UDHAAR';

export type PaymentMode = 'CASH' | 'UPI' | 'CARD' | 'CREDIT' | 'MIXED';

export interface UserDto {
  id: number;
  username: string;
  role: UserRole;
  displayName: string;
}

export interface BatchAvailabilityDto {
  id: number;
  medicineId: number;
  batchNo: string;
  expiryDate: string;
  mrp: number;
  ptr: number;
  qtyUnits: number;
  reservedUnits: number;
  availableUnits: number;
  isExpired: boolean;
}

export interface MedicineWithStockDto {
  id: number;
  name: string;
  saltComposition: string;
  manufacturer: string;
  packSize: number;
  gstPercent: number;
  hsnCode: string;
  unitLabel: 'TABLET' | 'CAPSULE' | 'UNIT';
  totalAvailableUnits: number;
  fefoBatch: BatchAvailabilityDto | null;
  batches: BatchAvailabilityDto[];
}

export interface BillItemDto {
  id: number;
  billId: number;
  medicineId: number;
  medicineName: string;
  saltComposition: string;
  manufacturer: string;
  packSize: number;
  batchId: number;
  batchNo: string;
  expiryDate: string;
  requestedQty: number;
  qtyUnits: number;
  unitType: UnitType;
  unitLabel?: 'TABLET' | 'CAPSULE' | 'UNIT';
  unitPrice: number;
  gstPercent: number;
  lineTotal: number;
  spokenText?: string | null;
}

export interface BillWithItemsDto {
  id: number;
  billNumber: string | null;
  status: BillStatus;
  paymentMode: PaymentMode | null;
  customerId: number | null;
  customerName: string | null;
  customerPhone: string | null;
  subtotalAmount: number;
  discountAmount: number;
  taxAmount: number;
  totalAmount: number;
  notes: string | null;
  createdAt: string;
  updatedAt: string;
  items: BillItemDto[];
}

export interface ApiErrorResponse {
  error: {
    code: string;
    message: string;
    details?: unknown;
  };
}

export type StockImportFieldKey =
  | 'itemName'
  | 'saltComposition'
  | 'manufacturer'
  | 'batchNo'
  | 'expiryDate'
  | 'packSize'
  | 'qty'
  | 'freeQty'
  | 'mrp'
  | 'ptr'
  | 'gstPercent'
  | 'hsnCode';

export type StockImportColumnMapping = Partial<Record<StockImportFieldKey, string>>;

export interface DistributorTemplateDto {
  id: number;
  distributorName: string;
  fileFormat: 'CSV' | 'XLSX' | 'TSV';
  columnMapping: StockImportColumnMapping;
  dateFormat: string;
  hasHeader: boolean;
  createdAt: string;
  updatedAt: string;
}

export interface StockImportPreviewRow {
  rowIndex: number;
  itemName: string;
  saltComposition: string;
  manufacturer: string;
  batchNo: string;
  expiryDate: string;
  packSize: number;
  qty: number;
  freeQty: number;
  qtyUnits: number;
  mrp: number;
  ptr: number;
  mrpPaise: number;
  ptrPaise: number;
  gstPercent: number;
  hsnCode: string;
  isNewMedicine: boolean;
  mrpChanged: boolean;
  ptrChanged: boolean;
  previousMrp: number | null;
  previousPtr: number | null;
  isNearExpiry: boolean;
  errors: string[];
  isValid: boolean;
  skip: boolean;
}

export interface StockImportParseResponse {
  fileName: string;
  fileFormat: 'CSV' | 'XLSX' | 'TSV';
  headers: string[];
  rawRows: Record<string, string>[];
  matchedTemplate: DistributorTemplateDto | null;
  suggestedMapping: StockImportColumnMapping;
}

export interface StockImportConfirmItem {
  rowIndex: number;
  itemName: string;
  saltComposition: string;
  manufacturer: string;
  batchNo: string;
  expiryDate: string;
  packSize: number;
  qty: number;
  freeQty: number;
  mrp: number;
  ptr: number;
  gstPercent: number;
  hsnCode: string;
}

export interface StockImportConfirmResponse {
  importedMedicines: number;
  importedBatches: number;
  vocabFilePath: string;
  vocabCount: number;
}

export type SpeakerFeedbackMode = 'VOICE_CHIME' | 'CHIME_ONLY' | 'MUTE_TOTALS';

export type WhisperModelSize = 'base' | 'small' | 'medium' | 'large-v3-turbo';

export type VoiceWorkerState = 'idle' | 'listening' | 'processing' | 'speaking';

export type VoiceIntentType =
  | 'ADD_ITEM'
  | 'UNDO_LAST'
  | 'REMOVE_ITEM'
  | 'HOLD_BILL'
  | 'RESUME_BILL'
  | 'UDHAAR_BILL'
  | 'CLOSE_BILL'
  | 'UNKNOWN';

export type VoiceCommandStatus =
  | 'EXECUTED'
  | 'AMBIGUOUS_STRENGTH'
  | 'OUT_OF_STOCK_SUBSTITUTE'
  | 'NO_MATCH'
  | 'CONFLICT'
  | 'ERROR';

export interface VoiceCommandRequest {
  transcript: string;
  allowSplit?: boolean;
}

export interface VoiceCustomerDto {
  id: number;
  name: string;
  currentBalance: number;
}

export interface VoiceCommandResponse {
  intent: VoiceIntentType;
  status: VoiceCommandStatus;
  spokenFeedback: string;
  draft: BillWithItemsDto | null;
  bill?: BillWithItemsDto | null;
  matchedMedicine?: MedicineWithStockDto | null;
  addedItems?: BillItemDto[];
  candidates?: MedicineWithStockDto[];
  substitute?: MedicineWithStockDto | null;
  customer?: VoiceCustomerDto | null;
  errorCode?: string;
}

export interface VoiceAliasUpsertRequest {
  spokenText: string;
  medicineId: number;
  defaultUnitType?: UnitType | null;
}

export interface VoiceAliasDto {
  id: number;
  alias: string;
  medicineId: number;
  medicineName: string;
  defaultUnitType: UnitType | null;
  confidenceBoost: number;
}

export interface VoiceDeviceDto {
  id: string;
  name: string;
  isDefault: boolean;
}

export interface VoiceStatusResponse {
  workerAvailable: boolean;
  state: VoiceWorkerState;
  model: WhisperModelSize;
  speakerMode: SpeakerFeedbackMode;
  microphoneDevice: string;
  vocabCount: number;
  micAvailable?: boolean;
  lastError?: string | null;
  lastCommandSeq?: number;
}


import fs from 'node:fs';
import path from 'node:path';

export const REPO_ROOT = path.resolve(__dirname, '..', '..');
export const API_DIR = path.join(REPO_ROOT, 'apps', 'api');
export const API_ENTRY = path.join(API_DIR, 'dist', 'index.js');
export const WEB_DIST_DIR = path.join(REPO_ROOT, 'apps', 'web', 'dist');
export const DESKTOP_DIR = path.join(REPO_ROOT, 'apps', 'desktop');
export const DESKTOP_ENTRY = path.join(DESKTOP_DIR, 'dist', 'main.js');

export function resolveElectronExe(): string {
  const candidates = [
    path.join(REPO_ROOT, 'node_modules', 'electron', 'dist', 'electron.exe'),
    path.join(DESKTOP_DIR, 'node_modules', 'electron', 'dist', 'electron.exe'),
  ];
  for (const candidate of candidates) {
    if (fs.existsSync(candidate)) {
      return candidate;
    }
  }
  throw new Error(
    `Electron binary not found in: ${candidates.join(', ')}. Run "npm run setup:electron" first.`,
  );
}

export const REQUIRED_SQLITE_TABLES = [
  'users',
  'medicines',
  'batches',
  'bills',
  'bill_items',
  'voice_aliases',
  'distributor_templates',
  'customers_khata',
  'khata_ledger',
  'settings',
] as const;

export interface ExpectedBatchSeed {
  batchNo: string;
  expiryDate: string;
  mrp: number;
  ptr: number;
  qtyUnits: number;
  isExpired: boolean;
}

export interface ExpectedMedicineSeed {
  name: string;
  saltComposition: string;
  manufacturer: string;
  packSize: number;
  gstPercent: number;
  hsnCode: string;
  batches: ExpectedBatchSeed[];
}

export const EXPECTED_SEEDED_MEDICINES: ExpectedMedicineSeed[] = [
  {
    name: 'Dolo 650',
    saltComposition: 'Paracetamol 650mg',
    manufacturer: 'Micro Labs',
    packSize: 15,
    gstPercent: 12,
    hsnCode: '3004',
    batches: [
      {
        batchNo: 'DL2509',
        expiryDate: '2025-09-30',
        mrp: 31.5,
        ptr: 22.0,
        qtyUnits: 30,
        isExpired: true,
      },
      {
        batchNo: 'DL2600',
        expiryDate: '2027-03-31',
        mrp: 33.6,
        ptr: 24.0,
        qtyUnits: 45,
        isExpired: false,
      },
      {
        batchNo: 'DL2601',
        expiryDate: '2027-08-31',
        mrp: 33.6,
        ptr: 24.0,
        qtyUnits: 165,
        isExpired: false,
      },
    ],
  },
  {
    name: 'Pan-D',
    saltComposition: 'Pantoprazole + Domperidone',
    manufacturer: 'Alkem',
    packSize: 15,
    gstPercent: 12,
    hsnCode: '3004',
    batches: [
      {
        batchNo: 'PD2612',
        expiryDate: '2027-02-15',
        mrp: 220.0,
        ptr: 155.0,
        qtyUnits: 75,
        isExpired: false,
      },
      {
        batchNo: 'PD2704',
        expiryDate: '2027-10-31',
        mrp: 220.0,
        ptr: 155.0,
        qtyUnits: 60,
        isExpired: false,
      },
    ],
  },
  {
    name: 'Augmentin 625 Duo',
    saltComposition: 'Amoxycillin + Clavulanic Acid',
    manufacturer: 'GSK',
    packSize: 10,
    gstPercent: 12,
    hsnCode: '3004',
    batches: [
      {
        batchNo: 'AG790',
        expiryDate: '2027-05-31',
        mrp: 215.0,
        ptr: 156.0,
        qtyUnits: 20,
        isExpired: false,
      },
      {
        batchNo: 'AG882',
        expiryDate: '2028-01-31',
        mrp: 223.0,
        ptr: 162.0,
        qtyUnits: 80,
        isExpired: false,
      },
    ],
  },
  {
    name: 'Telma 40',
    saltComposition: 'Telmisartan 40mg',
    manufacturer: 'Glenmark',
    packSize: 15,
    gstPercent: 12,
    hsnCode: '3004',
    batches: [
      {
        batchNo: 'TM2603',
        expiryDate: '2027-06-30',
        mrp: 185.0,
        ptr: 132.0,
        qtyUnits: 90,
        isExpired: false,
      },
      {
        batchNo: 'TM2701',
        expiryDate: '2028-03-31',
        mrp: 185.0,
        ptr: 132.0,
        qtyUnits: 150,
        isExpired: false,
      },
    ],
  },
  {
    name: 'Azithral 500',
    saltComposition: 'Azithromycin 500mg',
    manufacturer: 'Alembic',
    packSize: 5,
    gstPercent: 12,
    hsnCode: '3004',
    batches: [
      {
        batchNo: 'AZ2604',
        expiryDate: '2027-04-30',
        mrp: 131.5,
        ptr: 94.0,
        qtyUnits: 50,
        isExpired: false,
      },
      {
        batchNo: 'AZ2708',
        expiryDate: '2028-02-29',
        mrp: 131.5,
        ptr: 94.0,
        qtyUnits: 40,
        isExpired: false,
      },
    ],
  },
];

export const DEFAULT_ADMIN_USERNAME = 'admin';
export const DEFAULT_ADMIN_PIN = '1234';

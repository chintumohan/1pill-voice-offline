# 1Pill Pharmacy POS (`PharmacyPOS.exe`)

100% offline-first Windows pharmacy billing desktop app with cut-strip FEFO billing, bulk CSV/Excel stock import, and optional offline voice billing.

---

## 3-Step Setup for Medical Shops

### 1. Download & Install
1. Go to the **Releases** page of this GitHub repository and download **`PharmacyPOS.exe`**.
2. Double-click `PharmacyPOS.exe` to install **PharmacyPOS** on your Windows shop PC.
3. All shop data (SQLite database, bills, stock, and `medicine_vocab.txt`) is stored safely in your Windows user app-data folder (`%APPDATA%\@1pill\desktop` / `userData`), so future app updates never overwrite your inventory or bills.

### 2. First Login & Stock Import
1. Open **PharmacyPOS** from your Desktop or Start Menu shortcut.
2. Log in with the default admin username **`admin`** and PIN **`1234`** (change your PIN after first login).
3. Click **Import Stock** in the top bar to upload your distributor `.csv`, `.xlsx`, or `.xls` bills, save your distributor column template, review new medicines / MRP changes / near-expiry batches, and confirm import.

### 3. Optional: Bluetooth Mic & Offline Voice Pack
1. Pair your Bluetooth collar mic/headset in Windows and connect your shop speakers.
2. Open **Voice & Speaker** in the top bar, choose your Whisper model (default: `small`), and click **Download Offline Voice Pack** once while connected to the internet.
3. After downloading, disconnect or work offline anytime — voice billing (`"Bill add 2 strips Dolo 650"`, `"Hold bill"`, `"Cash bill"`, `"Udhaar Ramesh"`) runs 100% locally on your PC. *(If you skip voice setup, manual and CSV billing remain 100% usable.)*

---

## Developer Quick Commands
```powershell
npm install
npm run typecheck
npm run test
npm run smoke
npm run dist:win   # Builds release/PharmacyPOS.exe
```

import React, { useCallback, useEffect, useState } from 'react';
import {
  STOCK_IMPORT_FIELDS,
  validateAndNormalizeImportInput,
  type DistributorTemplateDto,
  type StockImportColumnMapping,
  type StockImportConfirmItem,
  type StockImportConfirmResponse,
  type StockImportFieldKey,
  type StockImportParseResponse,
  type StockImportPreviewRow,
} from '@1pill/shared';
import { ApiError, apiClient, formatInr } from '../api/client';

interface ImportStockPageProps {
  onUnauthorized: () => void;
  onImportSuccess?: () => void;
}

export const ImportStockPage: React.FC<ImportStockPageProps> = ({
  onUnauthorized,
  onImportSuccess,
}) => {
  const [templates, setTemplates] = useState<DistributorTemplateDto[]>([]);
  const [parseData, setParseData] = useState<StockImportParseResponse | null>(null);
  const [mapping, setMapping] = useState<StockImportColumnMapping>({});
  const [templateName, setTemplateName] = useState('');
  const [previewRows, setPreviewRows] = useState<StockImportPreviewRow[] | null>(null);
  const [isParsing, setIsParsing] = useState(false);
  const [isPreviewing, setIsPreviewing] = useState(false);
  const [isConfirming, setIsConfirming] = useState(false);
  const [isSavingTemplate, setIsSavingTemplate] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [infoMsg, setInfoMsg] = useState<string | null>(null);
  const [confirmResult, setConfirmResult] = useState<StockImportConfirmResponse | null>(null);

  const loadTemplates = useCallback(async () => {
    try {
      const res = await apiClient.listDistributorTemplates();
      setTemplates(res.templates);
    } catch (err) {
      if (err instanceof ApiError && err.status === 401) {
        onUnauthorized();
      }
    }
  }, [onUnauthorized]);

  useEffect(() => {
    void loadTemplates();
  }, [loadTemplates]);

  const handleFileChange = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;

    setErrorMsg(null);
    setInfoMsg(null);
    setConfirmResult(null);
    setPreviewRows(null);
    setIsParsing(true);

    try {
      const res = await apiClient.parseStockImportFile(file);
      setParseData(res);
      setMapping(res.suggestedMapping);
      if (res.matchedTemplate) {
        setTemplateName(res.matchedTemplate.distributorName);
        setInfoMsg(
          `Auto-detected saved template: "${res.matchedTemplate.distributorName}"`,
        );
      } else {
        setTemplateName('');
      }
    } catch (err) {
      if (err instanceof ApiError && err.status === 401) {
        onUnauthorized();
        return;
      }
      setErrorMsg(
        err instanceof Error ? err.message : 'Failed to parse spreadsheet.',
      );
      setParseData(null);
    } finally {
      setIsParsing(false);
    }
  };

  const handleMappingChange = (field: StockImportFieldKey, col: string) => {
    setMapping((prev) => ({
      ...prev,
      [field]: col || undefined,
    }));
  };

  const handleApplyTemplate = (templateIdStr: string) => {
    const id = Number(templateIdStr);
    const tpl = templates.find((t) => t.id === id);
    if (!tpl) return;
    setMapping(tpl.columnMapping);
    setTemplateName(tpl.distributorName);
    setInfoMsg(`Applied template "${tpl.distributorName}".`);
  };

  const handleSaveTemplate = async () => {
    if (!templateName.trim()) {
      setErrorMsg('Enter a distributor template name before saving.');
      return;
    }
    setErrorMsg(null);
    setIsSavingTemplate(true);
    try {
      const res = await apiClient.saveDistributorTemplate({
        distributorName: templateName.trim(),
        fileFormat: parseData?.fileFormat ?? 'CSV',
        columnMapping: mapping,
      });
      setInfoMsg(`Saved template "${res.template.distributorName}".`);
      await loadTemplates();
    } catch (err) {
      if (err instanceof ApiError && err.status === 401) {
        onUnauthorized();
        return;
      }
      setErrorMsg(
        err instanceof Error ? err.message : 'Failed to save template.',
      );
    } finally {
      setIsSavingTemplate(false);
    }
  };

  const handlePreview = async () => {
    if (!parseData) return;
    setErrorMsg(null);
    setConfirmResult(null);
    setIsPreviewing(true);
    try {
      const res = await apiClient.previewStockImport(parseData.rawRows, mapping);
      setPreviewRows(res.rows);
    } catch (err) {
      if (err instanceof ApiError && err.status === 401) {
        onUnauthorized();
        return;
      }
      setErrorMsg(
        err instanceof Error ? err.message : 'Failed to generate preview.',
      );
    } finally {
      setIsPreviewing(false);
    }
  };

  const handleRowEdit = (
    rowIndex: number,
    patch: Partial<
      Pick<
        StockImportPreviewRow,
        | 'itemName'
        | 'batchNo'
        | 'expiryDate'
        | 'packSize'
        | 'qty'
        | 'freeQty'
        | 'mrp'
        | 'ptr'
        | 'skip'
      >
    >,
  ) => {
    setPreviewRows((prev) => {
      if (!prev) return prev;
      return prev.map((row) => {
        if (row.rowIndex !== rowIndex) return row;
        const merged = { ...row, ...patch };
        if ('skip' in patch && Object.keys(patch).length === 1) {
          return merged;
        }
        const normalized = validateAndNormalizeImportInput({
          itemName: merged.itemName,
          saltComposition: merged.saltComposition,
          manufacturer: merged.manufacturer,
          batchNo: merged.batchNo,
          expiryDate: merged.expiryDate,
          packSize: merged.packSize,
          qty: merged.qty,
          freeQty: merged.freeQty,
          mrp: merged.mrp,
          ptr: merged.ptr,
          gstPercent: merged.gstPercent,
          hsnCode: merged.hsnCode,
        });
        const isValid = normalized.errors.length === 0;
        return {
          ...merged,
          expiryDate: normalized.expiryDate,
          qtyUnits: normalized.qtyUnits,
          mrpPaise: normalized.mrpPaise,
          ptrPaise: normalized.ptrPaise,
          errors: normalized.errors,
          isValid,
          skip: isValid ? false : merged.skip,
        };
      });
    });
  };

  const activeItems = (previewRows ?? []).filter((r) => !r.skip);
  const hasBlockingInvalidRows = activeItems.some((r) => !r.isValid);

  const handleConfirmImport = async () => {
    if (!previewRows || activeItems.length === 0 || hasBlockingInvalidRows) {
      return;
    }
    setErrorMsg(null);
    setIsConfirming(true);
    try {
      const items: StockImportConfirmItem[] = activeItems.map((r) => ({
        rowIndex: r.rowIndex,
        itemName: r.itemName,
        saltComposition: r.saltComposition,
        manufacturer: r.manufacturer,
        batchNo: r.batchNo,
        expiryDate: r.expiryDate,
        packSize: r.packSize,
        qty: r.qty,
        freeQty: r.freeQty,
        mrp: r.mrp,
        ptr: r.ptr,
        gstPercent: r.gstPercent,
        hsnCode: r.hsnCode,
      }));
      const res = await apiClient.confirmStockImport(items);
      setConfirmResult(res);
      setPreviewRows(null);
      setParseData(null);
      onImportSuccess?.();
    } catch (err) {
      if (err instanceof ApiError && err.status === 401) {
        onUnauthorized();
        return;
      }
      setErrorMsg(
        err instanceof Error ? err.message : 'Stock import failed.',
      );
    } finally {
      setIsConfirming(false);
    }
  };

  return (
    <section className="import-shell" data-testid="import-stock-page">
      <div className="import-card">
        <div className="import-card-header">
          <div>
            <h2>Bulk Distributor Stock Import</h2>
            <p className="import-subtitle">
              Upload offline <code>.csv</code>, <code>.xlsx</code>, or{' '}
              <code>.xls</code> distributor bills. Stock is stored in individual
              units with integer-paise pricing.
            </p>
          </div>

          <label className="btn btn--primary import-upload-label">
            {isParsing ? 'Parsing...' : 'Choose Spreadsheet (.csv/.xlsx/.xls)'}
            <input
              type="file"
              accept=".csv,.xlsx,.xls"
              data-testid="import-file-input"
              onChange={(e) => void handleFileChange(e)}
              disabled={isParsing}
              hidden
            />
          </label>
        </div>

        {errorMsg && (
          <div className="import-alert import-alert--error" role="alert" data-testid="import-error-banner">
            {errorMsg}
          </div>
        )}
        {infoMsg && (
          <div className="import-alert import-alert--info" data-testid="import-info-banner">
            {infoMsg}
          </div>
        )}
        {confirmResult && (
          <div className="import-alert import-alert--success" data-testid="import-success-banner">
            <strong>Import Complete:</strong> {confirmResult.importedMedicines}{' '}
            medicines, {confirmResult.importedBatches} batches imported. Voice
            vocabulary updated ({confirmResult.vocabCount} terms) at{' '}
            <code>{confirmResult.vocabFilePath}</code>.
          </div>
        )}
      </div>

      {parseData && (
        <div className="import-card" data-testid="column-mapping-section">
          <div className="import-section-top">
            <div>
              <h3>
                Column Mapping — {parseData.fileName} ({parseData.rawRows.length}{' '}
                rows)
              </h3>
            </div>

            <div className="import-template-controls">
              {templates.length > 0 && (
                <select
                  aria-label="Load saved template"
                  data-testid="template-select"
                  defaultValue=""
                  onChange={(e) => handleApplyTemplate(e.target.value)}
                >
                  <option value="" disabled>
                    Load saved template...
                  </option>
                  {templates.map((t) => (
                    <option key={t.id} value={t.id}>
                      {t.distributorName}
                    </option>
                  ))}
                </select>
              )}

              <input
                type="text"
                placeholder="Template name (e.g. Sri Balaji Pharma)"
                value={templateName}
                onChange={(e) => setTemplateName(e.target.value)}
                data-testid="template-name-input"
              />
              <button
                type="button"
                className="btn btn--outline"
                onClick={() => void handleSaveTemplate()}
                disabled={isSavingTemplate}
                data-testid="save-template-btn"
              >
                {isSavingTemplate ? 'Saving...' : 'Save Template'}
              </button>
            </div>
          </div>

          <div className="import-mapping-grid">
            {STOCK_IMPORT_FIELDS.map((field) => (
              <label key={field.key} className="import-mapping-field">
                <span>
                  {field.label}
                  {field.required ? ' *' : ''}
                </span>
                <select
                  value={mapping[field.key] ?? ''}
                  onChange={(e) => handleMappingChange(field.key, e.target.value)}
                  data-testid={`map-select-${field.key}`}
                >
                  <option value="">-- Not mapped --</option>
                  {parseData.headers.map((header) => (
                    <option key={header} value={header}>
                      {header}
                    </option>
                  ))}
                </select>
              </label>
            ))}
          </div>

          <div className="import-actions-row">
            <button
              type="button"
              className="btn btn--primary"
              onClick={() => void handlePreview()}
              disabled={isPreviewing}
              data-testid="preview-import-btn"
            >
              {isPreviewing ? 'Generating Preview...' : 'Review Stock Table'}
            </button>
          </div>
        </div>
      )}

      {previewRows && (
        <div className="import-card" data-testid="import-preview-section">
          <div className="import-section-top">
            <h3>
              Review Table ({activeItems.length} to import,{' '}
              {previewRows.length - activeItems.length} skipped)
            </h3>
            <button
              type="button"
              className="btn btn--primary"
              onClick={() => void handleConfirmImport()}
              disabled={
                isConfirming || activeItems.length === 0 || hasBlockingInvalidRows
              }
              data-testid="confirm-import-btn"
            >
              {isConfirming ? 'Importing...' : 'Confirm Import'}
            </button>
          </div>

          <div className="import-table-wrap">
            <table className="import-table" data-testid="import-preview-table">
              <thead>
                <tr>
                  <th>Skip</th>
                  <th>#</th>
                  <th>Flags</th>
                  <th>Item Name</th>
                  <th>Batch</th>
                  <th>Expiry</th>
                  <th>Pack</th>
                  <th>Qty</th>
                  <th>Free</th>
                  <th>Total Units</th>
                  <th>MRP</th>
                  <th>PTR</th>
                </tr>
              </thead>
              <tbody>
                {previewRows.map((row) => (
                  <tr
                    key={row.rowIndex}
                    className={
                      row.skip
                        ? 'import-row--skipped'
                        : !row.isValid
                          ? 'import-row--invalid'
                          : ''
                    }
                    data-testid={`preview-row-${row.rowIndex}`}
                  >
                    <td>
                      <input
                        type="checkbox"
                        checked={row.skip}
                        onChange={(e) =>
                          handleRowEdit(row.rowIndex, { skip: e.target.checked })
                        }
                        aria-label={`Skip row ${row.rowIndex}`}
                        data-testid={`skip-row-${row.rowIndex}`}
                      />
                    </td>
                    <td>{row.rowIndex}</td>
                    <td>
                      <div className="import-flags">
                        {row.isNewMedicine && (
                          <span className="flag-badge flag-badge--new">New</span>
                        )}
                        {(row.mrpChanged || row.ptrChanged) && (
                          <span
                            className="flag-badge flag-badge--price"
                            title={`Prev MRP: ${
                              row.previousMrp !== null
                                ? formatInr(row.previousMrp)
                                : 'N/A'
                            }`}
                          >
                            Price Change
                          </span>
                        )}
                        {row.isNearExpiry && (
                          <span className="flag-badge flag-badge--expiry">
                            Near Expiry
                          </span>
                        )}
                        {!row.isValid && (
                          <span
                            className="flag-badge flag-badge--invalid"
                            title={row.errors.join(' ')}
                          >
                            Invalid: {row.errors[0]}
                          </span>
                        )}
                      </div>
                    </td>
                    <td>
                      <input
                        className="import-cell-input"
                        value={row.itemName}
                        onChange={(e) =>
                          handleRowEdit(row.rowIndex, { itemName: e.target.value })
                        }
                      />
                    </td>
                    <td>
                      <input
                        className="import-cell-input import-cell-input--sm"
                        value={row.batchNo}
                        onChange={(e) =>
                          handleRowEdit(row.rowIndex, { batchNo: e.target.value })
                        }
                      />
                    </td>
                    <td>
                      <input
                        className="import-cell-input import-cell-input--sm"
                        value={row.expiryDate}
                        onChange={(e) =>
                          handleRowEdit(row.rowIndex, { expiryDate: e.target.value })
                        }
                      />
                    </td>
                    <td>
                      <input
                        type="number"
                        className="import-cell-input import-cell-input--xs"
                        value={row.packSize}
                        onChange={(e) =>
                          handleRowEdit(row.rowIndex, {
                            packSize: Number(e.target.value),
                          })
                        }
                      />
                    </td>
                    <td>
                      <input
                        type="number"
                        className="import-cell-input import-cell-input--xs"
                        value={row.qty}
                        onChange={(e) =>
                          handleRowEdit(row.rowIndex, {
                            qty: Number(e.target.value),
                          })
                        }
                      />
                    </td>
                    <td>
                      <input
                        type="number"
                        className="import-cell-input import-cell-input--xs"
                        value={row.freeQty}
                        onChange={(e) =>
                          handleRowEdit(row.rowIndex, {
                            freeQty: Number(e.target.value),
                          })
                        }
                      />
                    </td>
                    <td className="import-units-cell">{row.qtyUnits}</td>
                    <td>
                      <input
                        type="number"
                        step="0.01"
                        className="import-cell-input import-cell-input--xs"
                        value={row.mrp}
                        onChange={(e) =>
                          handleRowEdit(row.rowIndex, {
                            mrp: Number(e.target.value),
                          })
                        }
                      />
                    </td>
                    <td>
                      <input
                        type="number"
                        step="0.01"
                        className="import-cell-input import-cell-input--xs"
                        value={row.ptr}
                        onChange={(e) =>
                          handleRowEdit(row.rowIndex, {
                            ptr: Number(e.target.value),
                          })
                        }
                      />
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      )}
    </section>
  );
};

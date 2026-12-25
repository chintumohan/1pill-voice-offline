import React, { useEffect, useRef, useState } from 'react';
import type { BillItemDto, BillWithItemsDto, UnitType } from '@1pill/shared';
import { formatInr } from '../api/client';

export type DraftSaveStatus = 'saving' | 'saved' | 'error';

interface DraftBillPanelProps {
  bill: BillWithItemsDto | null;
  isLoading: boolean;
  isMutating: boolean;
  saveStatus: DraftSaveStatus;
  errorMessage: string | null;
  replacingItemId?: number | null;
  onDismissError: () => void;
  onUpdateItem: (
    itemId: number,
    payload: { qty?: number; unitType?: UnitType },
  ) => Promise<boolean>;
  onRemoveItem: (itemId: number) => Promise<void>;
  onStartReplaceItem?: (item: BillItemDto) => void;
  onHoldBill: () => Promise<void>;
  onClearDraft: () => Promise<void>;
}

interface DraftItemRowProps {
  item: BillItemDto;
  isMutating: boolean;
  isReplacing: boolean;
  onUpdateItem: (
    itemId: number,
    payload: { qty?: number; unitType?: UnitType },
  ) => Promise<boolean>;
  onRemoveItem: (itemId: number) => Promise<void>;
  onStartReplaceItem?: (item: BillItemDto) => void;
}

const DraftItemRow: React.FC<DraftItemRowProps> = ({
  item,
  isMutating,
  isReplacing,
  onUpdateItem,
  onRemoveItem,
  onStartReplaceItem,
}) => {
  const [localQty, setLocalQty] = useState<string>(String(item.requestedQty));
  const [preferredLooseUnit, setPreferredLooseUnit] = useState<'TABLET' | 'UNIT'>(() =>
    item.unitType === 'UNIT' || item.unitLabel === 'UNIT' ? 'UNIT' : 'TABLET',
  );
  const pendingCommitQtyRef = useRef<number | null>(null);

  useEffect(() => {
    setLocalQty(String(item.requestedQty));
  }, [item.requestedQty]);

  useEffect(() => {
    if (item.unitType === 'UNIT' || item.unitLabel === 'UNIT') {
      setPreferredLooseUnit('UNIT');
    }
  }, [item.unitType, item.unitLabel]);

  const looseUnitType: UnitType =
    item.unitType === 'UNIT' ? 'UNIT' : preferredLooseUnit;
  const looseLabel = looseUnitType;

  const commitQty = async (nextQty: number) => {
    if (!Number.isSafeInteger(nextQty) || nextQty < 1 || nextQty === item.requestedQty) {
      setLocalQty(String(item.requestedQty));
      return;
    }
    if (pendingCommitQtyRef.current === nextQty) {
      return;
    }
    pendingCommitQtyRef.current = nextQty;
    try {
      const ok = await onUpdateItem(item.id, { qty: nextQty });
      if (!ok) {
        setLocalQty(String(item.requestedQty));
      }
    } finally {
      pendingCommitQtyRef.current = null;
    }
  };

  const handleQtyInputChange = (e: React.ChangeEvent<HTMLInputElement>) => {
    setLocalQty(e.target.value);
  };

  const commitLocalQty = () => {
    const trimmed = localQty.trim();
    if (!/^\d+$/.test(trimmed)) {
      setLocalQty(String(item.requestedQty));
      return;
    }
    const parsed = Number(trimmed);
    if (!Number.isSafeInteger(parsed) || parsed < 1) {
      setLocalQty(String(item.requestedQty));
      return;
    }
    if (parsed !== item.requestedQty) {
      void commitQty(parsed);
    }
  };

  const spokenText = item.spokenText?.trim() || '';

  return (
    <tr
      className={`bill-item-row ${isReplacing ? 'bill-item-row--replacing' : ''}`}
      data-testid={`bill-item-${item.id}`}
      data-medicine-id={item.medicineId}
    >
      <td className="bill-col-medicine">
        <div className="bill-item-name">{item.medicineName}</div>
        <div className="bill-item-salt">{item.saltComposition}</div>
        {spokenText && (
          <span
            className="item-voice-tag"
            data-testid={`item-voice-tag-${item.id}`}
            title={`Added by voice: "${spokenText}"`}
          >
            Voice: &ldquo;{spokenText}&rdquo;
          </span>
        )}
      </td>

      <td className="bill-col-batch">
        <span className="batch-badge" data-testid={`item-batch-${item.id}`}>
          {item.batchNo}
        </span>
      </td>

      <td className="bill-col-expiry" data-testid={`item-expiry-${item.id}`}>
        {item.expiryDate}
      </td>

      <td className="bill-col-pack" data-testid={`item-pack-size-${item.id}`}>
        {item.packSize}
      </td>

      <td className="bill-col-unit">
        <div className="unit-toggle unit-toggle--compact" role="group" aria-label={`Unit for ${item.medicineName}`}>
          <button
            type="button"
            className={`unit-btn ${item.unitType === 'STRIP' ? 'unit-btn--active' : ''}`}
            data-testid={`item-unit-strip-${item.id}`}
            aria-pressed={item.unitType === 'STRIP'}
            disabled={isMutating}
            onClick={() => {
              if (item.unitType !== 'STRIP') {
                void onUpdateItem(item.id, { unitType: 'STRIP' });
              }
            }}
          >
            STRIP
          </button>
          <button
            type="button"
            className={`unit-btn ${item.unitType !== 'STRIP' ? 'unit-btn--active' : ''}`}
            data-testid={`item-unit-tablet-${item.id}`}
            aria-pressed={item.unitType !== 'STRIP'}
            disabled={isMutating}
            onClick={() => {
              if (item.unitType === 'STRIP') {
                void onUpdateItem(item.id, { unitType: looseUnitType });
              }
            }}
          >
            {looseLabel}
          </button>
        </div>
      </td>

      <td className="bill-col-qty">
        <div className="qty-stepper">
          <button
            type="button"
            className="stepper-btn"
            data-testid={`item-qty-dec-${item.id}`}
            aria-label={`Decrease quantity for ${item.medicineName}`}
            disabled={isMutating || item.requestedQty <= 1}
            onClick={() => void commitQty(item.requestedQty - 1)}
          >
            −
          </button>
          <input
            type="number"
            min={1}
            step={1}
            className="qty-input qty-input--compact"
            data-testid={`item-qty-input-${item.id}`}
            aria-label={`Quantity for ${item.medicineName}`}
            value={localQty}
            readOnly={isMutating}
            onChange={handleQtyInputChange}
            onBlur={commitLocalQty}
            onKeyDown={(e) => {
              if (e.key === 'Enter') {
                e.preventDefault();
                commitLocalQty();
              } else if (e.key === 'Escape') {
                e.preventDefault();
                setLocalQty(String(item.requestedQty));
              }
            }}
          />
          <button
            type="button"
            className="stepper-btn"
            data-testid={`item-qty-inc-${item.id}`}
            aria-label={`Increase quantity for ${item.medicineName}`}
            disabled={isMutating}
            onClick={() => void commitQty(item.requestedQty + 1)}
          >
            +
          </button>
        </div>
        <div className="qty-units-helper">({item.qtyUnits} units)</div>
      </td>

      <td className="bill-col-price num-cell" data-testid={`item-unit-price-${item.id}`}>
        {formatInr(item.unitPrice)}
      </td>

      <td className="bill-col-gst num-cell" data-testid={`item-gst-${item.id}`}>
        {item.gstPercent}%
      </td>

      <td className="bill-col-total num-cell" data-testid={`item-line-total-${item.id}`}>
        {formatInr(item.lineTotal)}
      </td>

      <td className="bill-col-remove">
        <div className="bill-row-actions">
          {spokenText && onStartReplaceItem && (
            <button
              type="button"
              className={`btn btn--outline btn--xs ${isReplacing ? 'btn--active-replace' : ''}`}
              data-testid={`item-replace-${item.id}`}
              aria-label={`Replace ${item.medicineName}`}
              disabled={isMutating}
              onClick={() => onStartReplaceItem(item)}
            >
              Replace
            </button>
          )}
          <button
            type="button"
            className="btn btn--danger-ghost btn--sm"
            data-testid={`item-remove-${item.id}`}
            aria-label={`Remove ${item.medicineName}`}
            disabled={isMutating}
            onClick={() => void onRemoveItem(item.id)}
          >
            Remove
          </button>
        </div>
      </td>
    </tr>
  );
};

export const DraftBillPanel: React.FC<DraftBillPanelProps> = ({
  bill,
  isLoading,
  isMutating,
  saveStatus,
  errorMessage,
  replacingItemId = null,
  onDismissError,
  onUpdateItem,
  onRemoveItem,
  onStartReplaceItem,
  onHoldBill,
  onClearDraft,
}) => {
  const items = bill?.items ?? [];
  const totalUnits = items.reduce((sum, item) => sum + item.qtyUnits, 0);

  const saveStatusText =
    saveStatus === 'saving'
      ? 'Saving...'
      : saveStatus === 'error'
        ? 'Save failed'
        : 'Saved';

  return (
    <section
      className="panel draft-panel"
      data-testid="draft-bill-panel"
      aria-label="Active Draft Bill"
    >
      <div className="panel-header draft-header">
        <div className="draft-title-group">
          <h2 className="panel-title">
            {bill ? `Draft Bill #${bill.id}` : 'Draft Bill'}
          </h2>
          <span className="status-badge status-badge--draft" data-testid="bill-status-badge">
            {bill?.status ?? 'DRAFT'}
          </span>
        </div>

        <span
          className={`save-status save-status--${saveStatus}`}
          data-testid="draft-save-status"
          aria-live="polite"
        >
          {saveStatusText}
        </span>
      </div>

      {errorMessage && (
        <div className="pos-error-banner" role="alert" data-testid="pos-error-banner">
          <span>{errorMessage}</span>
          <button
            type="button"
            className="btn btn--ghost btn--xs"
            aria-label="Dismiss error"
            onClick={onDismissError}
          >
            Dismiss
          </button>
        </div>
      )}

      <div className="draft-body">
        {isLoading ? (
          <div className="empty-state">Restoring draft bill from SQLite...</div>
        ) : items.length === 0 ? (
          <div className="empty-state empty-bill-state" data-testid="empty-bill-state">
            <p className="empty-bill-title">No items in current draft bill</p>
            <p className="empty-bill-subtitle">
              Select STRIP or TABLET/UNIT on any medicine in the catalog to add it with automatic FEFO batch allocation.
            </p>
          </div>
        ) : (
          <div className="bill-table-wrap">
            <table className="bill-table">
              <thead>
                <tr>
                  <th>Medicine</th>
                  <th>Batch</th>
                  <th>Expiry</th>
                  <th>Pack</th>
                  <th>Unit</th>
                  <th>Qty</th>
                  <th className="num-cell">Rate</th>
                  <th className="num-cell">GST</th>
                  <th className="num-cell">Line Total</th>
                  <th className="sr-only">Actions</th>
                </tr>
              </thead>
              <tbody data-testid="bill-items-list">
                {items.map((item) => (
                  <DraftItemRow
                    key={item.id}
                    item={item}
                    isMutating={isMutating}
                    isReplacing={replacingItemId === item.id}
                    onUpdateItem={onUpdateItem}
                    onRemoveItem={onRemoveItem}
                    onStartReplaceItem={onStartReplaceItem}
                  />
                ))}
              </tbody>
            </table>
          </div>
        )}
      </div>

      <footer className="draft-footer">
        <div className="draft-summary-meta">
          <span className="bill-item-count" data-testid="bill-item-count">
            {items.length} {items.length === 1 ? 'item' : 'items'} ({totalUnits} units)
          </span>
          <div className="tax-breakdown">
            <span>Taxable: {formatInr(bill?.subtotalAmount ?? 0)}</span>
            <span>·</span>
            <span>GST (incl.): {formatInr(bill?.taxAmount ?? 0)}</span>
          </div>
        </div>

        <div className="draft-footer-actions">
          <div className="grand-total-box">
            <span className="grand-total-label">Total Payable</span>
            <span className="grand-total-value" data-testid="bill-total">
              {formatInr(bill?.totalAmount ?? 0)}
            </span>
          </div>

          <button
            type="button"
            className="btn btn--outline"
            data-testid="hold-bill-button"
            disabled={isMutating || items.length === 0}
            onClick={() => void onHoldBill()}
          >
            Hold Bill
          </button>

          <button
            type="button"
            className="btn btn--secondary"
            data-testid="clear-draft-button"
            disabled={isMutating || items.length === 0}
            onClick={() => void onClearDraft()}
          >
            Clear Draft
          </button>
        </div>
      </footer>
    </section>
  );
};

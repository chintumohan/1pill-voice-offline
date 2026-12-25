import React from 'react';
import type { BillWithItemsDto } from '@1pill/shared';
import { formatInr } from '../api/client';

interface HeldBillsPanelProps {
  heldBills: BillWithItemsDto[];
  isLoading: boolean;
  isMutating: boolean;
  onResumeBill: (billId: number) => Promise<void>;
}

function formatHeldTimestamp(iso: string): string {
  try {
    const dt = new Date(iso);
    if (Number.isNaN(dt.getTime())) {
      return iso;
    }
    return dt.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
  } catch {
    return iso;
  }
}

export const HeldBillsPanel: React.FC<HeldBillsPanelProps> = ({
  heldBills,
  isLoading,
  isMutating,
  onResumeBill,
}) => {
  return (
    <section
      className="panel held-bills-panel"
      data-testid="held-bills-panel"
      aria-label="Held Bills"
    >
      <div className="panel-header held-bills-header">
        <div>
          <h3 className="panel-title held-bills-title">Held Bills</h3>
          <p className="panel-subtitle">Parked drafts ready to resume</p>
        </div>
        <span className="count-pill">{heldBills.length}</span>
      </div>

      <div className="held-bills-body">
        {isLoading ? (
          <div className="held-empty-state">Loading held bills...</div>
        ) : heldBills.length === 0 ? (
          <div className="held-empty-state" data-testid="empty-held-bills">
            No held bills. Click &ldquo;Hold Bill&rdquo; to park the active draft.
          </div>
        ) : (
          <ul className="held-bills-list">
            {heldBills.map((bill) => {
              const itemCount = bill.items.length;
              return (
                <li
                  key={bill.id}
                  className="held-bill-row"
                  data-testid={`held-bill-row-${bill.id}`}
                >
                  <div className="held-bill-meta">
                    <span className="held-bill-id">Bill #{bill.id}</span>
                    <span className="held-bill-details">
                      {itemCount} {itemCount === 1 ? 'item' : 'items'} · {formatInr(bill.totalAmount)} ·{' '}
                      {formatHeldTimestamp(bill.updatedAt)}
                    </span>
                  </div>
                  <button
                    type="button"
                    className="btn btn--secondary btn--sm"
                    data-testid={`resume-held-bill-${bill.id}`}
                    disabled={isMutating}
                    onClick={() => void onResumeBill(bill.id)}
                  >
                    Resume
                  </button>
                </li>
              );
            })}
          </ul>
        )}
      </div>
    </section>
  );
};

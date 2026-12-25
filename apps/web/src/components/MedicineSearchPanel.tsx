import React, { useCallback, useEffect, useRef, useState } from 'react';
import type { BillItemDto, MedicineWithStockDto, UnitType } from '@1pill/shared';
import { ApiError, apiClient, formatInr } from '../api/client';

interface MedicineSearchPanelProps {
  refreshTrigger: number;
  isMutating: boolean;
  replacingItem?: BillItemDto | null;
  onAddMedicine: (medicineId: number, qty: number, unitType: UnitType) => Promise<void>;
  onReplaceMedicine?: (replacingItem: BillItemDto, replacementMed: MedicineWithStockDto) => Promise<void>;
  onError: (message: string) => void;
  onUnauthorized: () => void;
}

function getLooseUnitType(med: MedicineWithStockDto): UnitType {
  return med.unitLabel === 'UNIT' ? 'UNIT' : 'TABLET';
}

function getLooseUnitLabel(med: MedicineWithStockDto): string {
  if (med.unitLabel === 'UNIT') return 'UNIT';
  return 'TABLET';
}

function getPackUnitSuffix(med: MedicineWithStockDto): string {
  if (med.unitLabel === 'CAPSULE') return 'caps';
  if (med.unitLabel === 'UNIT') return 'units';
  return 'tabs';
}

export const MedicineSearchPanel: React.FC<MedicineSearchPanelProps> = ({
  refreshTrigger,
  isMutating,
  replacingItem = null,
  onAddMedicine,
  onReplaceMedicine,
  onError,
  onUnauthorized,
}) => {
  const [query, setQuery] = useState('');
  const [medicines, setMedicines] = useState<MedicineWithStockDto[]>([]);
  const [isLoading, setIsLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [selectedUnits, setSelectedUnits] = useState<Record<number, UnitType>>({});
  const [qtyInputs, setQtyInputs] = useState<Record<number, string>>({});

  const searchInputRef = useRef<HTMLInputElement>(null);
  const abortControllerRef = useRef<AbortController | null>(null);
  const debounceTimerRef = useRef<number | null>(null);
  const isFirstLoadRef = useRef(true);

  const fetchMedicines = useCallback(
    async (searchTerm: string) => {
      if (abortControllerRef.current) {
        abortControllerRef.current.abort();
      }
      const controller = new AbortController();
      abortControllerRef.current = controller;

      setLoadError(null);
      try {
        const res = await apiClient.searchMedicines(searchTerm.trim(), controller.signal);
        if (!controller.signal.aborted) {
          setMedicines(res.medicines);
          setIsLoading(false);
        }
      } catch (err) {
        if (controller.signal.aborted) return;
        if (err instanceof DOMException && err.name === 'AbortError') return;
        if (err instanceof ApiError && err.status === 401) {
          onUnauthorized();
          return;
        }
        setLoadError(
          err instanceof Error ? err.message : 'Failed to load medicines from local database.',
        );
        setIsLoading(false);
      }
    },
    [onUnauthorized],
  );

  // Auto-focus search input on POS mount
  useEffect(() => {
    searchInputRef.current?.focus();
  }, []);

  // Global keyboard shortcuts: '/' or 'F2' focuses search input
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'F2') {
        e.preventDefault();
        searchInputRef.current?.focus();
        searchInputRef.current?.select();
        return;
      }

      if (e.key === '/') {
        const target = e.target as HTMLElement | null;
        const tag = target?.tagName;
        if (tag !== 'INPUT' && tag !== 'TEXTAREA' && tag !== 'SELECT') {
          e.preventDefault();
          searchInputRef.current?.focus();
          searchInputRef.current?.select();
        }
      }
    };

    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, []);

  // Initial immediate fetch + 150ms debounced search on query change
  useEffect(() => {
    if (debounceTimerRef.current !== null) {
      window.clearTimeout(debounceTimerRef.current);
      debounceTimerRef.current = null;
    }

    if (isFirstLoadRef.current) {
      isFirstLoadRef.current = false;
      void fetchMedicines(query);
      return;
    }

    debounceTimerRef.current = window.setTimeout(() => {
      void fetchMedicines(query);
    }, 150);

    return () => {
      if (debounceTimerRef.current !== null) {
        window.clearTimeout(debounceTimerRef.current);
      }
    };
  }, [query, fetchMedicines]);

  // Silent stock refresh after draft mutations
  useEffect(() => {
    if (refreshTrigger === 0) return;
    void fetchMedicines(query);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [refreshTrigger]);

  // Abort any pending request on unmount
  useEffect(() => {
    return () => {
      abortControllerRef.current?.abort();
    };
  }, []);

  const handleSearchKeyDown = (e: React.KeyboardEvent<HTMLInputElement>) => {
    if (e.key === 'Enter') {
      e.preventDefault();
      if (debounceTimerRef.current !== null) {
        window.clearTimeout(debounceTimerRef.current);
        debounceTimerRef.current = null;
      }
      void fetchMedicines(query);
    }
  };

  const handleAddClick = async (med: MedicineWithStockDto) => {
    if (replacingItem && onReplaceMedicine) {
      await onReplaceMedicine(replacingItem, med);
      return;
    }

    const rawQty = qtyInputs[med.id] ?? '1';
    const parsedQty = Number(rawQty);
    if (!Number.isInteger(parsedQty) || parsedQty < 1) {
      onError('Quantity must be a positive whole number (at least 1).');
      return;
    }

    const unitType = selectedUnits[med.id] ?? 'STRIP';
    await onAddMedicine(med.id, parsedQty, unitType);
  };

  return (
    <section
      className="panel search-panel"
      data-testid="medicine-search-panel"
      aria-label="Medicine Search"
    >
      <div className="panel-header">
        <div>
          <h2 className="panel-title">Medicine Catalog</h2>
          <p className="panel-subtitle">
            Search by brand name or salt · Press <kbd>/</kbd> or <kbd>F2</kbd>
          </p>
        </div>
        <span className="count-pill">{medicines.length} found</span>
      </div>

      <div className="search-bar-wrap">
        <input
          ref={searchInputRef}
          type="search"
          className="text-input search-input"
          data-testid="medicine-search-input"
          aria-label="Search medicine by name or salt composition"
          placeholder="Search medicine by name or salt (e.g. Dolo 650, Paracetamol)..."
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          onKeyDown={handleSearchKeyDown}
        />
        {query && (
          <button
            type="button"
            className="btn btn--ghost btn--sm"
            onClick={() => {
              setQuery('');
              searchInputRef.current?.focus();
            }}
          >
            Clear
          </button>
        )}
      </div>

      {loadError && (
        <div className="inline-error" role="alert">
          {loadError}
        </div>
      )}

      <div className="search-results-list">
        {isLoading ? (
          <div className="empty-state">Loading local medicine inventory...</div>
        ) : medicines.length === 0 ? (
          <div className="empty-state">
            No medicines match &ldquo;{query}&rdquo;. Try searching by generic salt or brand name.
          </div>
        ) : (
          medicines.map((med) => {
            const unitType = selectedUnits[med.id] ?? 'STRIP';
            const looseUnitType = getLooseUnitType(med);
            const looseUnitLabel = getLooseUnitLabel(med);
            const qtyValue = qtyInputs[med.id] ?? '1';
            const isOutOfStock = med.totalAvailableUnits <= 0 || !med.fefoBatch;
            const fefo = med.fefoBatch;
            const perUnitPrice = fefo ? fefo.mrp / med.packSize : null;
            const unitSuffix = getPackUnitSuffix(med);

            return (
              <article
                key={med.id}
                className={`medicine-card ${isOutOfStock ? 'medicine-card--oos' : ''}`}
                data-testid={`medicine-row-${med.id}`}
              >
                <div className="medicine-card-main">
                  <div className="medicine-title-row">
                    <h3 className="medicine-name" data-testid={`medicine-name-${med.id}`}>
                      {med.name}
                    </h3>
                    <span className="meta-badge">Pack: {med.packSize} {unitSuffix}/strip</span>
                    <span className="meta-badge">GST {med.gstPercent}%</span>
                  </div>

                  <p className="medicine-salt" data-testid={`medicine-salt-${med.id}`}>
                    {med.saltComposition}
                  </p>

                  <div className="medicine-meta-line">
                    <span>{med.manufacturer}</span>
                    <span>·</span>
                    <span>HSN {med.hsnCode}</span>
                  </div>

                  {fefo ? (
                    <div className="fefo-preview">
                      <span className="fefo-tag">FEFO Batch {fefo.batchNo}</span>
                      <span>Exp: {fefo.expiryDate}</span>
                      <span>Strip MRP: {formatInr(fefo.mrp)}</span>
                      {perUnitPrice !== null && (
                        <span>
                          ({formatInr(perUnitPrice)}/{med.unitLabel.toLowerCase()})
                        </span>
                      )}
                      <span className="stock-pill">
                        Avail: {med.totalAvailableUnits} {unitSuffix}
                      </span>
                    </div>
                  ) : (
                    <div className="fefo-preview fefo-preview--empty">
                      <span className="stock-pill stock-pill--oos">
                        No valid non-expired stock (Avail: 0)
                      </span>
                    </div>
                  )}
                </div>

                <div className="medicine-card-actions">
                  <div className="unit-toggle" role="group" aria-label={`Unit type for ${med.name}`}>
                    <button
                      type="button"
                      className={`unit-btn ${unitType === 'STRIP' ? 'unit-btn--active' : ''}`}
                      data-testid={`search-unit-strip-${med.id}`}
                      aria-pressed={unitType === 'STRIP'}
                      disabled={isOutOfStock}
                      onClick={() =>
                        setSelectedUnits((prev) => ({ ...prev, [med.id]: 'STRIP' }))
                      }
                    >
                      STRIP
                    </button>
                    <button
                      type="button"
                      className={`unit-btn ${unitType !== 'STRIP' ? 'unit-btn--active' : ''}`}
                      data-testid={`search-unit-tablet-${med.id}`}
                      aria-pressed={unitType !== 'STRIP'}
                      disabled={isOutOfStock}
                      onClick={() =>
                        setSelectedUnits((prev) => ({ ...prev, [med.id]: looseUnitType }))
                      }
                    >
                      {looseUnitLabel}
                    </button>
                  </div>

                  <div className="add-qty-group">
                    <label className="sr-only" htmlFor={`search-qty-${med.id}`}>
                      Quantity for {med.name}
                    </label>
                    <input
                      id={`search-qty-${med.id}`}
                      type="number"
                      min={1}
                      step={1}
                      className="qty-input"
                      data-testid={`search-qty-${med.id}`}
                      value={qtyValue}
                      disabled={isOutOfStock}
                      onChange={(e) => {
                        const val = e.target.value;
                        setQtyInputs((prev) => ({ ...prev, [med.id]: val }));
                      }}
                      onKeyDown={(e) => {
                        if (e.key === 'Enter' && !isOutOfStock && !isMutating) {
                          e.preventDefault();
                          void handleAddClick(med);
                        }
                      }}
                    />

                    <button
                      type="button"
                      className="btn btn--primary add-btn"
                      data-testid={`add-medicine-${med.id}`}
                      disabled={isOutOfStock || isMutating}
                      onClick={() => void handleAddClick(med)}
                    >
                      {isOutOfStock ? 'Out of Stock' : replacingItem ? 'Replace' : 'Add'}
                    </button>
                  </div>
                </div>
              </article>
            );
          })
        )}
      </div>
    </section>
  );
};

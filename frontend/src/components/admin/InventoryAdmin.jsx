import React, { useState, useEffect, useCallback, useMemo } from 'react';
import {
  Package,
  PlusCircle,
  ClipboardCheck,
  Trash2,
  ChefHat,
  BarChart3,
  Settings,
  AlertTriangle,
  Search,
  History,
  Pencil,
  ChevronDown,
  ChevronUp,
  Download,
  RefreshCw,
  Wifi,
  WifiOff
} from 'lucide-react';
import { Button } from '../common/Button';
import { Modal } from '../common/Modal';
import { Badge } from '../common/Badge';
import { Alert } from '../common/Alert';
import { TableScrollContainer } from '../common/PagePrimitives';
import { InventorySetupAndMasters } from './InventorySetupAndMasters';
import { InventoryStockOps } from './InventoryStockOps';
import { ProductRecipeManager } from './ProductRecipeManager';
import { useRealtime } from '../../context/RealtimeContext';
import { api } from '../../services/api';

const PRIMARY_SECTIONS = [
  { id: 'overview', label: 'Current Stock', desc: 'Check stock & alerts', Icon: Package },
  { id: 'purchases', label: 'Add Stock', desc: 'Record purchases', Icon: PlusCircle },
  { id: 'counts', label: 'Daily Stock Check', desc: 'Physical count', Icon: ClipboardCheck },
  { id: 'wastage', label: 'Record Wastage', desc: 'Spoilage & spills', Icon: Trash2 },
  { id: 'items_recipes', label: 'Items & Recipes', desc: 'Ingredients & menu', Icon: ChefHat },
  { id: 'reports', label: 'Reports', desc: 'Stock & cost reports', Icon: BarChart3 },
  { id: 'settings', label: 'Inventory Settings', desc: 'Setup, units & suppliers', Icon: Settings }
];

const WASTAGE_REASONS = [
  { value: 'SPOILED', label: 'Spoiled' },
  { value: 'EXPIRED', label: 'Expired' },
  { value: 'SPILLED', label: 'Spilled' },
  { value: 'DAMAGED', label: 'Damaged' },
  { value: 'PREPARATION_WASTAGE', label: 'Preparation wastage' },
  { value: 'OTHER', label: 'Other' }
];

const REPORT_TABS = [
  { id: 'current', label: 'Current Stock' },
  { id: 'purchases', label: 'Stock Purchase History' },
  { id: 'consumption', label: 'Ingredient Consumption' },
  { id: 'wastage', label: 'Wastage History' },
  { id: 'adjustments', label: 'Stock Count & Adjustments' },
  { id: 'low_stock', label: 'Low-Stock Items' },
  { id: 'valuation', label: 'Inventory Valuation' },
  { id: 'recipe_costs', label: 'Product & Recipe Costs' },
  { id: 'supplier_history', label: 'Supplier Purchase History' }
];

function mapLegacySubTab(subTab) {
  switch (subTab) {
    case 'purchases':
    case 'opening':
      return { section: 'purchases', inner: subTab };
    case 'counts':
      return { section: 'counts', inner: 'counts' };
    case 'wastage':
    case 'adjustments':
      return { section: 'wastage', inner: 'wastage' };
    case 'recipes':
    case 'mappings':
      return { section: 'items_recipes', inner: 'recipes' };
    case 'items':
      return { section: 'items_recipes', inner: 'ingredients' };
    case 'reports':
      return { section: 'reports', inner: 'current' };
    case 'setup':
    case 'units':
    case 'categories':
    case 'suppliers':
    case 'settings':
      return { section: 'settings', inner: subTab === 'settings' ? 'setup' : subTab };
    case 'overview':
    default:
      return { section: 'overview', inner: 'overview' };
  }
}

function getStockStatusInfo(item) {
  const onHand = Number(item.total_on_hand ?? item.quantity_on_hand ?? 0);
  const minLevel = Number(item.minimum_stock ?? item.minimum_stock_level ?? 0);
  if (onHand < 0) {
    return { key: 'NEGATIVE', label: 'Negative Stock', badge: 'danger', color: 'var(--color-danger)' };
  }
  if (!item.uom_id && !item.uom_code) {
    return { key: 'INCOMPLETE', label: 'Incomplete Setup', badge: 'warning', color: 'var(--color-warning)' };
  }
  if (onHand <= 0) {
    return { key: 'OUT_OF_STOCK', label: 'Out of Stock', badge: 'danger', color: 'var(--color-danger)' };
  }
  if (minLevel > 0 && onHand <= minLevel) {
    return { key: 'LOW_STOCK', label: 'Low Stock', badge: 'warning', color: 'var(--color-warning)' };
  }
  return { key: 'AVAILABLE', label: 'Available', badge: 'success', color: 'var(--color-success)' };
}

export function InventoryAdmin({ initialSubTab = 'overview' } = {}) {
  const { subscribe: subscribeRealtime, isConnected: realtimeConnected } = useRealtime() || {};
  const mappedInitial = useMemo(() => mapLegacySubTab(initialSubTab), [initialSubTab]);

  const [section, setSection] = useState(mappedInitial.section);
  const [itemsRecipesTab, setItemsRecipesTab] = useState(
    mappedInitial.section === 'items_recipes' ? mappedInitial.inner : 'ingredients'
  );
  const [settingsTab, setSettingsTab] = useState(
    mappedInitial.section === 'settings' ? mappedInitial.inner : 'setup'
  );
  const [preselectedPurchaseItemId, setPreselectedPurchaseItemId] = useState('');

  useEffect(() => {
    const next = mapLegacySubTab(initialSubTab);
    setSection(next.section);
    if (next.section === 'items_recipes') setItemsRecipesTab(next.inner);
    if (next.section === 'settings') setSettingsTab(next.inner);
  }, [initialSubTab]);

  const [items, setItems] = useState([]);
  const [categories, setCategories] = useState([]);
  const [locations, setLocations] = useState([]);
  const [uoms, setUoms] = useState([]);
  const [suppliers, setSuppliers] = useState([]);
  const [overview, setOverview] = useState(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState(null);
  const [notice, setNotice] = useState(null);
  const [isOffline, setIsOffline] = useState(typeof navigator !== 'undefined' ? !navigator.onLine : false);

  // Current Stock filters
  const [searchQuery, setSearchQuery] = useState('');
  const [categoryFilter, setCategoryFilter] = useState('');
  const [statusFilter, setStatusFilter] = useState('ALL');

  // Simplified Add / Edit Ingredient Modal
  const [ingModalOpen, setIngModalOpen] = useState(false);
  const [editingIngredient, setEditingIngredient] = useState(null);
  const [showAdvancedIng, setShowAdvancedIng] = useState(false);
  const [inlineUnitOpen, setInlineUnitOpen] = useState(false);
  const [inlineUnitForm, setInlineUnitForm] = useState({ name: '', code: '' });
  const [ingForm, setIngForm] = useState({
    name: '',
    uomId: '',
    openingQuantity: '',
    openingTotalCost: '',
    minimumStock: '2',
    sku: '',
    categoryId: '',
    itemType: 'INGREDIENT',
    purchaseUomId: '',
    recipeUomId: '',
    defaultLocationId: '',
    currentCost: '',
    reorderLevel: '2',
    reorderQuantity: '5',
    trackExpiry: false
  });
  const [submitting, setSubmitting] = useState(false);

  // Stock History Modal
  const [historyModalItem, setHistoryModalItem] = useState(null);
  const [historyRows, setHistoryRows] = useState([]);
  const [historyLoading, setHistoryLoading] = useState(false);

  // Wastage section state
  const [wastageForm, setWastageForm] = useState({
    inventoryItemId: '',
    quantity: '',
    uomId: '',
    reason: 'SPOILED',
    notes: '',
    locationId: ''
  });
  const [wastageHistory, setWastageHistory] = useState([]);

  // Reports section state
  const [reportTab, setReportTab] = useState('current');
  const [reportData, setReportData] = useState({
    purchases: [],
    movements: [],
    wastage: [],
    lowStock: [],
    valuation: null,
    recipeCosts: [],
    suppliers: []
  });
  const [reportLoading, setReportLoading] = useState(false);

  useEffect(() => {
    const onOnline = () => setIsOffline(false);
    const onOffline = () => setIsOffline(true);
    window.addEventListener('online', onOnline);
    window.addEventListener('offline', onOffline);
    return () => {
      window.removeEventListener('online', onOnline);
      window.removeEventListener('offline', onOffline);
    };
  }, []);

  const loadData = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const [ovRes, itRes, catRes, locRes, uomRes, supRes] = await Promise.all([
        api.inventory.getOverview().catch(() => ({ data: null })),
        api.inventory.listItems().catch(() => ({ data: [] })),
        api.inventory.listCategories().catch(() => ({ data: [] })),
        api.inventory.listLocations().catch(() => ({ data: [] })),
        api.inventory.listUoms().catch(() => ({ data: [] })),
        api.inventory.listSuppliers().catch(() => ({ data: [] }))
      ]);
      setOverview(ovRes?.data || null);
      const itemList = itRes?.data || [];
      setItems(itemList);
      setCategories(catRes?.data || []);
      const locList = locRes?.data || [];
      setLocations(locList);
      setUoms(uomRes?.data || []);
      setSuppliers(supRes?.data || []);
      setWastageForm((prev) => ({
        ...prev,
        locationId: prev.locationId || locList[0]?.id || ''
      }));
    } catch (err) {
      setError(err.message || 'Failed to load inventory data');
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    loadData();
  }, [loadData]);

  useEffect(() => {
    if (!subscribeRealtime) return undefined;
    return subscribeRealtime(['inventory.updated'], () => loadData());
  }, [subscribeRealtime, loadData]);

  const loadWastageHistory = useCallback(async () => {
    try {
      const res = await api.inventory.getWastageReport().catch(() => ({ data: [] }));
      setWastageHistory(res?.data || []);
    } catch {
      setWastageHistory([]);
    }
  }, []);

  useEffect(() => {
    if (section === 'wastage') {
      loadWastageHistory();
    }
  }, [section, loadWastageHistory]);

  const loadReports = useCallback(async () => {
    setReportLoading(true);
    try {
      const [purRes, movRes, wasRes, lowRes, valRes, recRes] = await Promise.all([
        api.inventory.listPurchases().catch(() => ({ data: [] })),
        api.inventory.listHistory({ limit: 100 }).catch(() => ({ data: [] })),
        api.inventory.getWastageReport().catch(() => ({ data: [] })),
        api.inventory.getLowStockReport().catch(() => ({ data: [] })),
        api.inventory.getValuationReport().catch(() => ({ data: null })),
        api.inventory.getRecipeDashboard().catch(() => ({ data: [] }))
      ]);
      setReportData({
        purchases: purRes?.data || [],
        movements: movRes?.data || [],
        wastage: wasRes?.data || [],
        lowStock: lowRes?.data || [],
        valuation: valRes?.data || null,
        recipeCosts: recRes?.data || [],
        suppliers
      });
    } finally {
      setReportLoading(false);
    }
  }, [suppliers]);

  useEffect(() => {
    if (section === 'reports') {
      loadReports();
    }
  }, [section, loadReports]);

  // Enrich items with balance info from overview if listItems doesn't include it
  const enrichedItems = useMemo(() => {
    const balanceByItem = new Map();
    for (const b of overview?.balances || []) {
      const id = b.inventory_item_id || b.item_id;
      if (!id) continue;
      const prev = balanceByItem.get(id) || 0;
      balanceByItem.set(id, prev + Number(b.quantity_on_hand || 0));
    }
    return items.map((it) => {
      const hasOnHand = it.total_on_hand !== undefined && it.total_on_hand !== null;
      const totalOnHand = hasOnHand ? Number(it.total_on_hand) : (balanceByItem.get(it.id) ?? 0);
      const statusInfo = getStockStatusInfo({ ...it, total_on_hand: totalOnHand });
      return {
        ...it,
        total_on_hand: totalOnHand,
        statusInfo
      };
    });
  }, [items, overview]);

  const summaryCounts = useMemo(() => {
    let low = 0;
    let out = 0;
    for (const it of enrichedItems) {
      if (it.statusInfo.key === 'LOW_STOCK') low += 1;
      if (it.statusInfo.key === 'OUT_OF_STOCK' || it.statusInfo.key === 'NEGATIVE') out += 1;
    }
    return {
      total: enrichedItems.length,
      low,
      out
    };
  }, [enrichedItems]);

  const filteredItems = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    return enrichedItems.filter((it) => {
      if (q && !it.name?.toLowerCase().includes(q) && !it.sku?.toLowerCase().includes(q)) return false;
      if (categoryFilter && it.category_id !== categoryFilter) return false;
      if (statusFilter !== 'ALL' && it.statusInfo.key !== statusFilter) return false;
      return true;
    });
  }, [enrichedItems, searchQuery, categoryFilter, statusFilter]);

  const openAddIngredientModal = () => {
    setEditingIngredient(null);
    setShowAdvancedIng(false);
    setInlineUnitOpen(false);
    setIngForm({
      name: '',
      uomId: uoms[0]?.id || '',
      openingQuantity: '',
      openingTotalCost: '',
      minimumStock: '2',
      sku: '',
      categoryId: '',
      itemType: 'INGREDIENT',
      purchaseUomId: uoms[0]?.id || '',
      recipeUomId: uoms[0]?.id || '',
      defaultLocationId: locations[0]?.id || '',
      currentCost: '',
      reorderLevel: '2',
      reorderQuantity: '5',
      trackExpiry: false
    });
    setIngModalOpen(true);
  };

  const openEditIngredientModal = (it) => {
    setEditingIngredient(it);
    setShowAdvancedIng(false);
    setInlineUnitOpen(false);
    setIngForm({
      name: it.name || '',
      uomId: it.uom_id || uoms[0]?.id || '',
      openingQuantity: '',
      openingTotalCost: '',
      minimumStock: String(it.minimum_stock ?? it.minimum_stock_level ?? '0'),
      sku: it.sku || '',
      categoryId: it.category_id || '',
      itemType: it.item_type || 'INGREDIENT',
      purchaseUomId: it.purchase_uom_id || it.uom_id || '',
      recipeUomId: it.recipe_uom_id || it.uom_id || '',
      defaultLocationId: it.default_location_id || locations[0]?.id || '',
      currentCost: String(it.current_cost ?? it.cost_price ?? '0'),
      reorderLevel: String(it.reorder_level ?? it.minimum_stock ?? '0'),
      reorderQuantity: String(it.reorder_quantity ?? '0'),
      trackExpiry: Boolean(it.track_expiry)
    });
    setIngModalOpen(true);
  };

  const handleCreateInlineUnit = async () => {
    if (!inlineUnitForm.name.trim()) return;
    const code = (inlineUnitForm.code.trim() || inlineUnitForm.name.trim().slice(0, 6)).toUpperCase();
    try {
      const res = await api.inventory.createUom({ name: inlineUnitForm.name.trim(), code });
      const created = res?.data;
      await loadData();
      if (created?.id) {
        setIngForm((f) => ({
          ...f,
          uomId: created.id,
          purchaseUomId: f.purchaseUomId || created.id,
          recipeUomId: f.recipeUomId || created.id
        }));
      }
      setInlineUnitOpen(false);
      setInlineUnitForm({ name: '', code: '' });
    } catch (err) {
      setError(err.message || 'Failed to add measurement unit');
    }
  };

  const handleSaveIngredient = async (e) => {
    e.preventDefault();
    if (!ingForm.name.trim()) {
      setError('Ingredient name is required.');
      return;
    }
    if (!ingForm.uomId) {
      setError('Please select a measurement unit.');
      return;
    }
    setSubmitting(true);
    setError(null);
    try {
      const openQty = Number(ingForm.openingQuantity || 0);
      const openCost = Number(ingForm.openingTotalCost || 0);
      const computedUnitCost = openQty > 0 && openCost > 0
        ? (openCost / openQty).toFixed(4)
        : (ingForm.currentCost || '0');

      if (editingIngredient) {
        // Never overwrite or recreate opening stock on edit
        await api.inventory.updateItem(editingIngredient.id, {
          name: ingForm.name.trim(),
          sku: ingForm.sku.trim() || editingIngredient.sku,
          uomId: ingForm.uomId,
          purchaseUomId: ingForm.purchaseUomId || ingForm.uomId,
          recipeUomId: ingForm.recipeUomId || ingForm.uomId,
          categoryId: ingForm.categoryId || null,
          itemType: ingForm.itemType,
          defaultLocationId: ingForm.defaultLocationId || null,
          currentCost: Number(ingForm.currentCost || editingIngredient.current_cost || 0),
          minimumStock: Number(ingForm.minimumStock || 0),
          reorderLevel: Number(ingForm.reorderLevel || ingForm.minimumStock || 0),
          reorderQuantity: Number(ingForm.reorderQuantity || 0),
          trackExpiry: Boolean(ingForm.trackExpiry)
        });
        setNotice(`Updated "${ingForm.name.trim()}" successfully.`);
      } else {
        const autoSku = ingForm.sku.trim() ||
          `ING-${ingForm.name.trim().replace(/[^a-zA-Z0-9]/g, '').toUpperCase().slice(0, 5) || 'ITEM'}-${Date.now().toString().slice(-4)}`;
        const created = await api.inventory.createItem({
          name: ingForm.name.trim(),
          sku: autoSku,
          uomId: ingForm.uomId,
          purchaseUomId: ingForm.purchaseUomId || ingForm.uomId,
          recipeUomId: ingForm.recipeUomId || ingForm.uomId,
          categoryId: ingForm.categoryId || null,
          itemType: ingForm.itemType,
          defaultLocationId: ingForm.defaultLocationId || locations[0]?.id || null,
          currentCost: computedUnitCost,
          minimumStock: ingForm.minimumStock || '0',
          reorderLevel: ingForm.reorderLevel || ingForm.minimumStock || '0',
          reorderQuantity: ingForm.reorderQuantity || '0',
          trackExpiry: Boolean(ingForm.trackExpiry)
        });

        const newItemId = created?.data?.id;
        if (newItemId && openQty > 0) {
          await api.inventory.initializeOpeningStock({
            locationId: ingForm.defaultLocationId || locations[0]?.id || undefined,
            items: [{
              inventoryItemId: newItemId,
              quantity: openQty,
              unitCost: openQty > 0 && openCost > 0 ? openCost / openQty : 0
            }]
          });
        }
        setNotice(`Added "${ingForm.name.trim()}"${openQty > 0 ? ' with opening stock recorded' : ''}.`);
      }
      setIngModalOpen(false);
      await loadData();
    } catch (err) {
      setError(err.message || 'Failed to save ingredient');
    } finally {
      setSubmitting(false);
    }
  };

  const openStockHistory = async (it) => {
    setHistoryModalItem(it);
    setHistoryLoading(true);
    try {
      const res = await api.inventory.listHistory({ itemId: it.id, limit: 50 });
      setHistoryRows(res?.data || []);
    } catch {
      setHistoryRows([]);
    } finally {
      setHistoryLoading(false);
    }
  };

  const handleSaveWastage = async (e) => {
    e.preventDefault();
    if (!wastageForm.inventoryItemId || !wastageForm.quantity || Number(wastageForm.quantity) <= 0) {
      setError('Please select an ingredient and enter a valid wasted quantity.');
      return;
    }
    setSubmitting(true);
    setError(null);
    try {
      await api.inventory.submitWastageAdjustment({
        locationId: wastageForm.locationId || locations[0]?.id || undefined,
        adjustmentType: 'WASTAGE',
        reason: wastageForm.reason,
        notes: wastageForm.notes || undefined,
        items: [{
          inventoryItemId: wastageForm.inventoryItemId,
          quantity: Number(wastageForm.quantity),
          uomId: wastageForm.uomId || undefined
        }]
      });
      setNotice('Wastage recorded and stock updated.');
      setWastageForm((prev) => ({ ...prev, inventoryItemId: '', quantity: '', notes: '' }));
      await Promise.all([loadData(), loadWastageHistory()]);
    } catch (err) {
      setError(err.message || 'Failed to record wastage');
    } finally {
      setSubmitting(false);
    }
  };

  const selectedWasteItem = enrichedItems.find((i) => i.id === wastageForm.inventoryItemId);
  const estimatedWastageCost = selectedWasteItem && Number(wastageForm.quantity || 0) > 0
    ? Number(wastageForm.quantity) * Number(selectedWasteItem.current_cost ?? selectedWasteItem.cost_price ?? 0)
    : 0;

  const openingUnitCostPreview = Number(ingForm.openingQuantity || 0) > 0 && Number(ingForm.openingTotalCost || 0) > 0
    ? (Number(ingForm.openingTotalCost) / Number(ingForm.openingQuantity)).toFixed(2)
    : null;

  const selectedUnitObj = uoms.find((u) => u.id === ingForm.uomId);

  const exportCsv = (filename, headers, rows) => {
    const csvLines = [headers.join(','), ...rows.map((r) => r.map((c) => `"${String(c ?? '').replace(/"/g, '""')}"`).join(','))];
    const blob = new Blob([csvLines.join('\n')], { type: 'text/csv;charset=utf-8;' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = filename;
    a.click();
    URL.revokeObjectURL(url);
  };

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: '16px' }}>
      {/* Top Action Cards Navigation */}
      <div
        style={{
          display: 'grid',
          gridTemplateColumns: 'repeat(auto-fit, minmax(145px, 1fr))',
          gap: '10px'
        }}
      >
        {PRIMARY_SECTIONS.map(({ id, label, desc, Icon }) => {
          const active = section === id;
          return (
            <button
              key={id}
              type="button"
              onClick={() => {
                setSection(id);
                setError(null);
              }}
              style={{
                display: 'flex',
                flexDirection: 'column',
                alignItems: 'flex-start',
                gap: '4px',
                padding: '12px 14px',
                borderRadius: '12px',
                border: active ? '2px solid var(--color-primary, #16a34a)' : '1px solid var(--color-border, #e5e7eb)',
                background: active ? 'rgba(22, 163, 74, 0.08)' : 'var(--color-surface, #ffffff)',
                cursor: 'pointer',
                textAlign: 'left',
                transition: 'all 0.15s ease'
              }}
            >
              <div style={{ display: 'flex', alignItems: 'center', gap: '8px', color: active ? 'var(--color-primary, #16a34a)' : 'var(--color-heading, #111827)' }}>
                <Icon size={18} />
                <span style={{ fontWeight: 700, fontSize: '0.9rem' }}>{label}</span>
              </div>
              <span style={{ fontSize: '0.75rem', color: 'var(--color-text-muted, #6b7280)' }}>{desc}</span>
            </button>
          );
        })}
      </div>

      {/* Sync Indicator + Refresh */}
      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: '8px' }}>
        <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
          <Badge variant={isOffline ? 'warning' : (realtimeConnected ? 'success' : 'secondary')}>
            <span style={{ display: 'inline-flex', alignItems: 'center', gap: '5px' }}>
              {isOffline ? <WifiOff size={13} /> : <Wifi size={13} />}
              {isOffline ? 'Saved locally — awaiting sync' : 'Synced'}
            </span>
          </Badge>
          {summaryCounts.low + summaryCounts.out > 0 && section !== 'overview' && (
            <button
              type="button"
              onClick={() => { setSection('overview'); setStatusFilter('LOW_STOCK'); }}
              style={{
                border: '1px solid #f59e0b',
                background: '#fffbeb',
                color: '#92400e',
                borderRadius: '999px',
                padding: '4px 10px',
                fontSize: '0.78rem',
                fontWeight: 600,
                cursor: 'pointer',
                display: 'inline-flex',
                alignItems: 'center',
                gap: '5px'
              }}
            >
              <AlertTriangle size={13} />
              {summaryCounts.low} Low · {summaryCounts.out} Out of Stock
            </button>
          )}
        </div>
        <Button variant="secondary" size="sm" onClick={loadData} disabled={loading}>
          <RefreshCw size={14} style={{ marginRight: '6px' }} />
          Refresh
        </Button>
      </div>

      {error && <Alert type="danger" message={error} onClose={() => setError(null)} />}
      {notice && <Alert type="success" message={notice} onClose={() => setNotice(null)} />}

      {/* =====================================================================
          1. CURRENT STOCK
          ===================================================================== */}
      {section === 'overview' && (
        <div style={{ display: 'flex', flexDirection: 'column', gap: '16px' }}>
          <div className="stat-card-row">
            <div className="stat-card" style={{ cursor: 'pointer' }} onClick={() => setStatusFilter('ALL')}>
              <span className="stat-card-title">Total Stock Items</span>
              <span className="stat-card-val mono">{summaryCounts.total}</span>
            </div>
            <div className="stat-card" style={{ cursor: 'pointer' }} onClick={() => setStatusFilter('LOW_STOCK')}>
              <span className="stat-card-title">Low-Stock Items</span>
              <span className="stat-card-val mono" style={{ color: 'var(--color-warning)' }}>{summaryCounts.low}</span>
            </div>
            <div className="stat-card" style={{ cursor: 'pointer' }} onClick={() => setStatusFilter('OUT_OF_STOCK')}>
              <span className="stat-card-title">Out-of-Stock Items</span>
              <span className="stat-card-val mono" style={{ color: 'var(--color-danger)' }}>{summaryCounts.out}</span>
            </div>
          </div>

          {/* Search & Filters */}
          <div className="admin-toolbar" style={{ flexWrap: 'wrap', gap: '10px' }}>
            <div style={{ display: 'flex', gap: '8px', flexWrap: 'wrap', flex: 1 }}>
              <div style={{ position: 'relative', minWidth: '210px', flex: '1 1 210px' }}>
                <Search size={15} style={{ position: 'absolute', left: '10px', top: '50%', transform: 'translateY(-50%)', color: 'var(--color-text-muted)' }} />
                <input
                  className="input"
                  style={{ paddingLeft: '32px' }}
                  placeholder="Search ingredients..."
                  value={searchQuery}
                  onChange={(e) => setSearchQuery(e.target.value)}
                />
              </div>
              <select className="input" style={{ width: 'auto', minWidth: '160px' }} value={categoryFilter} onChange={(e) => setCategoryFilter(e.target.value)}>
                <option value="">All Categories</option>
                {categories.map((c) => <option key={c.id} value={c.id}>{c.name}</option>)}
              </select>
              <select className="input" style={{ width: 'auto', minWidth: '150px' }} value={statusFilter} onChange={(e) => setStatusFilter(e.target.value)}>
                <option value="ALL">All Statuses</option>
                <option value="AVAILABLE">Available</option>
                <option value="LOW_STOCK">Low Stock</option>
                <option value="OUT_OF_STOCK">Out of Stock</option>
                <option value="NEGATIVE">Negative Stock</option>
              </select>
            </div>
            <div style={{ display: 'flex', gap: '8px' }}>
              <Button variant="secondary" size="sm" onClick={openAddIngredientModal}>+ Add Ingredient</Button>
              <Button variant="primary" size="sm" onClick={() => setSection('purchases')}>+ Add Stock</Button>
            </div>
          </div>

          {/* Clean Current Stock Table */}
          <div className="admin-table-card">
            <TableScrollContainer>
              <table className="admin-table">
                <thead>
                  <tr>
                    <th>Ingredient</th>
                    <th className="text-right">Current Stock</th>
                    <th>Unit</th>
                    <th>Status</th>
                    <th className="text-right">Quick Actions</th>
                  </tr>
                </thead>
                <tbody>
                  {loading ? (
                    <tr><td colSpan="5" style={{ textAlign: 'center', padding: '24px', color: 'var(--color-text-muted)' }}>Loading stock...</td></tr>
                  ) : filteredItems.length === 0 ? (
                    <tr><td colSpan="5" style={{ textAlign: 'center', padding: '24px', color: 'var(--color-text-muted)' }}>No matching ingredients found.</td></tr>
                  ) : (
                    filteredItems.map((it) => (
                      <tr key={it.id}>
                        <td>
                          <div style={{ fontWeight: 700 }}>{it.name}</div>
                          {it.category_name && <div className="text-xs text-muted">{it.category_name}</div>}
                        </td>
                        <td className="text-right mono" style={{ fontWeight: 700, color: it.statusInfo.color }}>
                          {Number(it.total_on_hand || 0).toFixed(2)}
                        </td>
                        <td>{it.uom_name || it.uom_code || '—'}</td>
                        <td>
                          <Badge variant={it.statusInfo.badge}>{it.statusInfo.label}</Badge>
                        </td>
                        <td className="text-right">
                          <div style={{ display: 'inline-flex', gap: '6px', flexWrap: 'wrap', justifyContent: 'flex-end' }}>
                            <Button
                              size="sm"
                              variant="primary"
                              onClick={() => {
                                setPreselectedPurchaseItemId(it.id);
                                setSection('purchases');
                              }}
                            >
                              + Add Stock
                            </Button>
                            <Button size="sm" variant="secondary" onClick={() => openStockHistory(it)} title="View Stock History">
                              <History size={14} />
                            </Button>
                            <Button size="sm" variant="secondary" onClick={() => openEditIngredientModal(it)} title="Edit Ingredient">
                              <Pencil size={14} />
                            </Button>
                          </div>
                        </td>
                      </tr>
                    ))
                  )}
                </tbody>
              </table>
            </TableScrollContainer>
          </div>
        </div>
      )}

      {/* =====================================================================
          2. ADD STOCK (PURCHASES)
          ===================================================================== */}
      {section === 'purchases' && (
        <InventoryStockOps
          activeSection="purchases"
          preselectedItemId={preselectedPurchaseItemId}
          onStockUpdated={loadData}
        />
      )}

      {/* =====================================================================
          3. DAILY STOCK CHECK
          ===================================================================== */}
      {section === 'counts' && (
        <InventoryStockOps activeSection="counts" onStockUpdated={loadData} />
      )}

      {/* =====================================================================
          4. RECORD WASTAGE
          ===================================================================== */}
      {section === 'wastage' && (
        <div style={{ display: 'flex', flexDirection: 'column', gap: '16px' }}>
          <div className="card" style={{ padding: '20px' }}>
            <h3 style={{ margin: '0 0 4px', fontSize: '1.05rem', fontWeight: 700 }}>Record Wastage</h3>
            <p className="text-xs text-muted" style={{ margin: '0 0 14px' }}>
              Select the wasted ingredient, quantity, and reason. Stock and wastage cost are calculated automatically.
            </p>
            <form onSubmit={handleSaveWastage} style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(190px, 1fr))', gap: '12px' }}>
              <div>
                <label className="text-xs font-bold">Ingredient *</label>
                <select
                  className="input"
                  value={wastageForm.inventoryItemId}
                  onChange={(e) => {
                    const it = enrichedItems.find((x) => x.id === e.target.value);
                    setWastageForm((f) => ({ ...f, inventoryItemId: e.target.value, uomId: it?.uom_id || '' }));
                  }}
                  required
                >
                  <option value="">Select ingredient...</option>
                  {enrichedItems.map((it) => (
                    <option key={it.id} value={it.id}>
                      {it.name} ({Number(it.total_on_hand || 0).toFixed(2)} {it.uom_code || ''})
                    </option>
                  ))}
                </select>
              </div>
              <div>
                <label className="text-xs font-bold">Quantity Wasted *</label>
                <input
                  className="input"
                  type="number"
                  step="0.01"
                  min="0.01"
                  placeholder="e.g. 0.5"
                  value={wastageForm.quantity}
                  onChange={(e) => setWastageForm((f) => ({ ...f, quantity: e.target.value }))}
                  required
                />
              </div>
              <div>
                <label className="text-xs font-bold">Measurement Unit</label>
                <select
                  className="input"
                  value={wastageForm.uomId}
                  onChange={(e) => setWastageForm((f) => ({ ...f, uomId: e.target.value }))}
                >
                  <option value="">Default unit</option>
                  {uoms.map((u) => <option key={u.id} value={u.id}>{u.name} ({u.code})</option>)}
                </select>
              </div>
              <div>
                <label className="text-xs font-bold">Reason *</label>
                <select
                  className="input"
                  value={wastageForm.reason}
                  onChange={(e) => setWastageForm((f) => ({ ...f, reason: e.target.value }))}
                >
                  {WASTAGE_REASONS.map((r) => <option key={r.value} value={r.value}>{r.label}</option>)}
                </select>
              </div>
              <div>
                <label className="text-xs font-bold">Notes (Optional)</label>
                <input
                  className="input"
                  placeholder="Optional details..."
                  value={wastageForm.notes}
                  onChange={(e) => setWastageForm((f) => ({ ...f, notes: e.target.value }))}
                />
              </div>
              <div style={{ display: 'flex', alignItems: 'flex-end' }}>
                <Button type="submit" variant="danger" disabled={submitting} style={{ width: '100%' }}>
                  {submitting ? 'Saving...' : 'Save Wastage'}
                </Button>
              </div>
            </form>
            {selectedWasteItem && Number(wastageForm.quantity || 0) > 0 && (
              <div style={{ marginTop: '12px', padding: '10px 14px', borderRadius: '8px', background: '#fef2f2', color: '#991b1b', fontSize: '0.85rem' }}>
                Stock deduction: <strong>{wastageForm.quantity} {selectedWasteItem.uom_code || ''}</strong> · Estimated wastage cost: <strong>₹{estimatedWastageCost.toFixed(2)}</strong>
              </div>
            )}
          </div>

          <div className="admin-table-card">
            <div style={{ padding: '14px 16px', borderBottom: '1px solid var(--color-border)' }}>
              <h4 style={{ margin: 0, fontSize: '0.95rem' }}>Wastage History</h4>
            </div>
            <TableScrollContainer>
              <table className="admin-table">
                <thead>
                  <tr>
                    <th>Date</th>
                    <th>Ingredient</th>
                    <th className="text-right">Quantity</th>
                    <th>Reason</th>
                    <th className="text-right">Wastage Cost</th>
                    <th>Recorded By</th>
                  </tr>
                </thead>
                <tbody>
                  {wastageHistory.length === 0 ? (
                    <tr><td colSpan="6" style={{ textAlign: 'center', padding: '20px', color: 'var(--color-text-muted)' }}>No wastage recorded yet.</td></tr>
                  ) : wastageHistory.map((w, idx) => (
                    <tr key={w.id || idx}>
                      <td className="text-xs">{w.created_at ? new Date(w.created_at).toLocaleString() : '—'}</td>
                      <td style={{ fontWeight: 600 }}>{w.item_name || w.name || '—'}</td>
                      <td className="text-right mono">{Math.abs(Number(w.quantity_change ?? w.quantity ?? 0)).toFixed(2)} {w.uom_code || ''}</td>
                      <td>{w.reason || 'Wastage'}</td>
                      <td className="text-right mono">₹{Number(w.total_cost ?? w.wastage_cost ?? 0).toFixed(2)}</td>
                      <td className="text-xs">{w.recorded_by_name || w.created_by_name || 'Staff'}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </TableScrollContainer>
          </div>
        </div>
      )}

      {/* =====================================================================
          5. ITEMS & RECIPES
          ===================================================================== */}
      {section === 'items_recipes' && (
        <div style={{ display: 'flex', flexDirection: 'column', gap: '14px' }}>
          <div className="ui-tabs" role="tablist">
            <button
              type="button"
              role="tab"
              aria-selected={itemsRecipesTab === 'ingredients'}
              className={`ui-tab ${itemsRecipesTab === 'ingredients' ? 'active' : ''}`}
              onClick={() => setItemsRecipesTab('ingredients')}
            >
              A. Ingredients
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={itemsRecipesTab === 'recipes'}
              className={`ui-tab ${itemsRecipesTab === 'recipes' ? 'active' : ''}`}
              onClick={() => setItemsRecipesTab('recipes')}
            >
              B. Product Recipes / SOP
            </button>
          </div>

          {itemsRecipesTab === 'ingredients' && (
            <InventorySetupAndMasters activeSection="items" onNavigateSection={(s) => {
              if (s === 'units' || s === 'categories' || s === 'setup') {
                setSection('settings');
                setSettingsTab(s);
              }
            }} />
          )}
          {itemsRecipesTab === 'recipes' && <ProductRecipeManager />}
        </div>
      )}

      {/* =====================================================================
          6. REPORTS
          ===================================================================== */}
      {section === 'reports' && (
        <div style={{ display: 'flex', flexDirection: 'column', gap: '14px' }}>
          <div className="ui-tabs" role="tablist" style={{ overflowX: 'auto' }}>
            {REPORT_TABS.map((rt) => (
              <button
                key={rt.id}
                type="button"
                role="tab"
                aria-selected={reportTab === rt.id}
                className={`ui-tab ${reportTab === rt.id ? 'active' : ''}`}
                onClick={() => setReportTab(rt.id)}
                style={{ whiteSpace: 'nowrap' }}
              >
                {rt.label}
              </button>
            ))}
          </div>

          {reportLoading ? (
            <div className="card" style={{ padding: '24px', textAlign: 'center', color: 'var(--color-text-muted)' }}>Loading report...</div>
          ) : (
            <div className="admin-table-card">
              <div style={{ padding: '12px 16px', display: 'flex', justifyContent: 'space-between', alignItems: 'center', borderBottom: '1px solid var(--color-border)' }}>
                <h4 style={{ margin: 0, fontSize: '0.95rem' }}>{REPORT_TABS.find((t) => t.id === reportTab)?.label}</h4>
                <Button
                  size="sm"
                  variant="secondary"
                  onClick={() => {
                    if (reportTab === 'current') {
                      exportCsv('current-stock.csv', ['Ingredient', 'Current Stock', 'Unit', 'Status'], enrichedItems.map((i) => [i.name, i.total_on_hand, i.uom_code, i.statusInfo.label]));
                    } else if (reportTab === 'low_stock') {
                      exportCsv('low-stock.csv', ['Ingredient', 'Current Stock', 'Min Level'], reportData.lowStock.map((i) => [i.name || i.item_name, i.total_on_hand ?? i.quantity_on_hand, i.minimum_stock ?? i.reorder_level]));
                    } else {
                      exportCsv(`inventory-${reportTab}.csv`, ['Summary'], [['Exported from 8it Cafe Inventory']]);
                    }
                  }}
                >
                  <Download size={14} style={{ marginRight: '5px' }} /> Export CSV
                </Button>
              </div>

              {reportTab === 'current' && (
                <TableScrollContainer>
                  <table className="admin-table">
                    <thead><tr><th>Ingredient</th><th className="text-right">Current Stock</th><th>Unit</th><th>Status</th></tr></thead>
                    <tbody>
                      {enrichedItems.map((it) => (
                        <tr key={it.id}>
                          <td style={{ fontWeight: 600 }}>{it.name}</td>
                          <td className="text-right mono">{Number(it.total_on_hand || 0).toFixed(2)}</td>
                          <td>{it.uom_code || it.uom_name || '—'}</td>
                          <td><Badge variant={it.statusInfo.badge}>{it.statusInfo.label}</Badge></td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </TableScrollContainer>
              )}

              {reportTab === 'purchases' && (
                <TableScrollContainer>
                  <table className="admin-table">
                    <thead><tr><th>Date</th><th>Supplier</th><th>Reference</th><th>Status</th><th className="text-right">Total Cost</th></tr></thead>
                    <tbody>
                      {reportData.purchases.length === 0 ? (
                        <tr><td colSpan="5" style={{ textAlign: 'center', padding: '20px' }}>No purchases recorded.</td></tr>
                      ) : reportData.purchases.map((p) => (
                        <tr key={p.id}>
                          <td className="text-xs">{p.purchase_date || (p.created_at ? new Date(p.created_at).toLocaleDateString() : '—')}</td>
                          <td style={{ fontWeight: 600 }}>{p.supplier_name || 'Walk-in / Direct'}</td>
                          <td className="mono text-xs">{p.invoice_reference || p.purchase_number || '—'}</td>
                          <td><Badge variant={p.status === 'RECEIVED' ? 'success' : 'warning'}>{p.status}</Badge></td>
                          <td className="text-right mono">₹{Number(p.total_amount || 0).toFixed(2)}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </TableScrollContainer>
              )}

              {reportTab === 'consumption' && (
                <TableScrollContainer>
                  <table className="admin-table">
                    <thead><tr><th>Date</th><th>Ingredient</th><th>Type</th><th className="text-right">Qty Used</th><th>Notes</th></tr></thead>
                    <tbody>
                      {reportData.movements.filter((m) => ['SALE_DEDUCTION', 'DEDUCTION', 'RECIPE_DEDUCTION', 'PRODUCTION_CONSUME'].includes(m.movement_type)).length === 0 ? (
                        <tr><td colSpan="5" style={{ textAlign: 'center', padding: '20px' }}>No ingredient consumption movements recorded yet.</td></tr>
                      ) : reportData.movements
                        .filter((m) => ['SALE_DEDUCTION', 'DEDUCTION', 'RECIPE_DEDUCTION', 'PRODUCTION_CONSUME'].includes(m.movement_type))
                        .map((m, idx) => (
                          <tr key={m.id || idx}>
                            <td className="text-xs">{m.created_at ? new Date(m.created_at).toLocaleString() : '—'}</td>
                            <td style={{ fontWeight: 600 }}>{m.item_name || m.name || '—'}</td>
                            <td className="text-xs">{m.movement_type}</td>
                            <td className="text-right mono">{Math.abs(Number(m.quantity_change || 0)).toFixed(2)} {m.uom_code || ''}</td>
                            <td className="text-xs">{m.notes || '—'}</td>
                          </tr>
                        ))}
                    </tbody>
                  </table>
                </TableScrollContainer>
              )}

              {reportTab === 'wastage' && (
                <TableScrollContainer>
                  <table className="admin-table">
                    <thead><tr><th>Date</th><th>Ingredient</th><th className="text-right">Qty</th><th>Reason</th><th className="text-right">Cost</th></tr></thead>
                    <tbody>
                      {reportData.wastage.length === 0 ? (
                        <tr><td colSpan="5" style={{ textAlign: 'center', padding: '20px' }}>No wastage entries.</td></tr>
                      ) : reportData.wastage.map((w, idx) => (
                        <tr key={w.id || idx}>
                          <td className="text-xs">{w.created_at ? new Date(w.created_at).toLocaleString() : '—'}</td>
                          <td style={{ fontWeight: 600 }}>{w.item_name || w.name || '—'}</td>
                          <td className="text-right mono">{Math.abs(Number(w.quantity_change ?? w.quantity ?? 0)).toFixed(2)}</td>
                          <td>{w.reason || 'Wastage'}</td>
                          <td className="text-right mono">₹{Number(w.total_cost ?? w.wastage_cost ?? 0).toFixed(2)}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </TableScrollContainer>
              )}

              {reportTab === 'adjustments' && (
                <TableScrollContainer>
                  <table className="admin-table">
                    <thead><tr><th>Date</th><th>Ingredient</th><th>Movement</th><th className="text-right">Change</th><th>Notes</th></tr></thead>
                    <tbody>
                      {reportData.movements.filter((m) => ['ADJUSTMENT', 'CYCLE_COUNT', 'OPENING_STOCK'].includes(m.movement_type)).length === 0 ? (
                        <tr><td colSpan="5" style={{ textAlign: 'center', padding: '20px' }}>No stock counts or adjustments recorded.</td></tr>
                      ) : reportData.movements
                        .filter((m) => ['ADJUSTMENT', 'CYCLE_COUNT', 'OPENING_STOCK'].includes(m.movement_type))
                        .map((m, idx) => (
                          <tr key={m.id || idx}>
                            <td className="text-xs">{m.created_at ? new Date(m.created_at).toLocaleString() : '—'}</td>
                            <td style={{ fontWeight: 600 }}>{m.item_name || m.name || '—'}</td>
                            <td className="text-xs">{m.movement_type}</td>
                            <td className="text-right mono">{Number(m.quantity_change || 0).toFixed(2)}</td>
                            <td className="text-xs">{m.notes || m.reason || '—'}</td>
                          </tr>
                        ))}
                    </tbody>
                  </table>
                </TableScrollContainer>
              )}

              {reportTab === 'low_stock' && (
                <TableScrollContainer>
                  <table className="admin-table">
                    <thead><tr><th>Ingredient</th><th className="text-right">On Hand</th><th className="text-right">Alert Level</th></tr></thead>
                    <tbody>
                      {reportData.lowStock.length === 0 ? (
                        <tr><td colSpan="3" style={{ textAlign: 'center', padding: '20px' }}>No low-stock items right now.</td></tr>
                      ) : reportData.lowStock.map((it, idx) => (
                        <tr key={it.id || idx}>
                          <td style={{ fontWeight: 600 }}>{it.name || it.item_name}</td>
                          <td className="text-right mono" style={{ color: 'var(--color-danger)' }}>{Number(it.total_on_hand ?? it.quantity_on_hand ?? 0).toFixed(2)} {it.uom_code || ''}</td>
                          <td className="text-right mono">{Number(it.minimum_stock ?? it.reorder_level ?? 0).toFixed(2)} {it.uom_code || ''}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </TableScrollContainer>
              )}

              {reportTab === 'valuation' && (
                <div style={{ padding: '16px' }}>
                  <div className="stat-card-row" style={{ marginBottom: '12px' }}>
                    <div className="stat-card">
                      <span className="stat-card-title">Total Inventory Value</span>
                      <span className="stat-card-val mono" style={{ color: 'var(--color-success)' }}>
                        ₹{Number(reportData.valuation?.totalValuation ?? overview?.totalValuation ?? 0).toFixed(2)}
                      </span>
                    </div>
                  </div>
                  <TableScrollContainer>
                    <table className="admin-table">
                      <thead><tr><th>Ingredient</th><th className="text-right">Qty</th><th className="text-right">Avg Cost</th><th className="text-right">Total Value</th></tr></thead>
                      <tbody>
                        {(overview?.balances || []).map((b, idx) => (
                          <tr key={idx}>
                            <td style={{ fontWeight: 600 }}>{b.item_name}</td>
                            <td className="text-right mono">{Number(b.quantity_on_hand || 0).toFixed(2)}</td>
                            <td className="text-right mono">₹{Number(b.average_cost || 0).toFixed(2)}</td>
                            <td className="text-right mono" style={{ fontWeight: 700 }}>₹{(Number(b.quantity_on_hand || 0) * Number(b.average_cost || 0)).toFixed(2)}</td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </TableScrollContainer>
                </div>
              )}

              {reportTab === 'recipe_costs' && (
                <TableScrollContainer>
                  <table className="admin-table">
                    <thead><tr><th>Menu Product</th><th className="text-right">Selling Price</th><th className="text-right">Recipe Cost</th><th>Status</th></tr></thead>
                    <tbody>
                      {reportData.recipeCosts.length === 0 ? (
                        <tr><td colSpan="4" style={{ textAlign: 'center', padding: '20px' }}>No product recipe cost data yet.</td></tr>
                      ) : reportData.recipeCosts.map((r, idx) => (
                        <tr key={r.product_id || idx}>
                          <td style={{ fontWeight: 600 }}>{r.product_name || r.name}</td>
                          <td className="text-right mono">₹{Number(r.selling_price || 0).toFixed(2)}</td>
                          <td className="text-right mono">{r.recipe_cost !== null && r.recipe_cost !== undefined ? `₹${Number(r.recipe_cost).toFixed(2)}` : 'Missing cost'}</td>
                          <td><Badge variant={r.has_recipe ? 'success' : 'warning'}>{r.has_recipe ? 'Configured' : 'Missing Recipe'}</Badge></td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </TableScrollContainer>
              )}

              {reportTab === 'supplier_history' && (
                <TableScrollContainer>
                  <table className="admin-table">
                    <thead><tr><th>Supplier</th><th>Phone</th><th className="text-right">Purchases</th><th className="text-right">Total Spend</th></tr></thead>
                    <tbody>
                      {suppliers.length === 0 ? (
                        <tr><td colSpan="4" style={{ textAlign: 'center', padding: '20px' }}>No suppliers configured.</td></tr>
                      ) : suppliers.map((s) => {
                        const supPurchases = reportData.purchases.filter((p) => p.supplier_id === s.id);
                        const spend = supPurchases.reduce((acc, p) => acc + Number(p.total_amount || 0), 0);
                        return (
                          <tr key={s.id}>
                            <td style={{ fontWeight: 600 }}>{s.name}</td>
                            <td className="text-xs">{s.phone || '—'}</td>
                            <td className="text-right mono">{supPurchases.length}</td>
                            <td className="text-right mono">₹{spend.toFixed(2)}</td>
                          </tr>
                        );
                      })}
                    </tbody>
                  </table>
                </TableScrollContainer>
              )}
            </div>
          )}
        </div>
      )}

      {/* =====================================================================
          7. INVENTORY SETTINGS
          ===================================================================== */}
      {section === 'settings' && (
        <div style={{ display: 'flex', flexDirection: 'column', gap: '14px' }}>
          <div className="ui-tabs" role="tablist">
            {[
              { id: 'setup', label: 'Setup Wizard' },
              { id: 'units', label: 'Measurement Units' },
              { id: 'categories', label: 'Ingredient Categories' },
              { id: 'suppliers', label: 'Suppliers' }
            ].map((t) => (
              <button
                key={t.id}
                type="button"
                role="tab"
                aria-selected={settingsTab === t.id}
                className={`ui-tab ${settingsTab === t.id ? 'active' : ''}`}
                onClick={() => setSettingsTab(t.id)}
              >
                {t.label}
              </button>
            ))}
          </div>

          {(settingsTab === 'setup' || settingsTab === 'units' || settingsTab === 'categories') && (
            <InventorySetupAndMasters
              activeSection={settingsTab}
              onNavigateSection={(target) => {
                if (target === 'recipes') {
                  setSection('items_recipes');
                  setItemsRecipesTab('recipes');
                } else if (target === 'items') {
                  setSection('items_recipes');
                  setItemsRecipesTab('ingredients');
                } else {
                  setSettingsTab(target);
                }
              }}
            />
          )}
          {settingsTab === 'suppliers' && (
            <InventoryStockOps activeSection="suppliers" onStockUpdated={loadData} />
          )}
        </div>
      )}

      {/* =====================================================================
          SIMPLIFIED ADD / EDIT INGREDIENT MODAL (with Expandable Advanced)
          ===================================================================== */}
      <Modal
        isOpen={ingModalOpen}
        onClose={() => setIngModalOpen(false)}
        title={editingIngredient ? `Edit Ingredient — ${editingIngredient.name}` : 'Add New Ingredient'}
      >
        <form onSubmit={handleSaveIngredient} style={{ display: 'flex', flexDirection: 'column', gap: '12px' }}>
          <div>
            <label className="text-xs font-bold">1. Ingredient Name *</label>
            <input
              className="input"
              placeholder="e.g. Milk, Coffee Beans, Sugar"
              value={ingForm.name}
              onChange={(e) => setIngForm({ ...ingForm, name: e.target.value })}
              required
            />
          </div>

          <div>
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
              <label className="text-xs font-bold">2. Measurement Unit *</label>
              <button
                type="button"
                onClick={() => setInlineUnitOpen((v) => !v)}
                style={{ background: 'none', border: 'none', color: 'var(--color-primary, #16a34a)', fontSize: '0.78rem', fontWeight: 700, cursor: 'pointer' }}
              >
                + Add New Unit
              </button>
            </div>
            <select
              className="input"
              value={ingForm.uomId}
              onChange={(e) => setIngForm({ ...ingForm, uomId: e.target.value })}
              required
            >
              <option value="">Select measurement unit...</option>
              {uoms.map((u) => <option key={u.id} value={u.id}>{u.name} ({u.code})</option>)}
            </select>
            {inlineUnitOpen && (
              <div style={{ display: 'flex', gap: '6px', marginTop: '8px', padding: '8px', background: '#f9fafb', borderRadius: '8px' }}>
                <input
                  className="input"
                  placeholder="Unit name (e.g. Tin)"
                  value={inlineUnitForm.name}
                  onChange={(e) => setInlineUnitForm({ ...inlineUnitForm, name: e.target.value })}
                />
                <input
                  className="input"
                  style={{ width: '90px' }}
                  placeholder="Code"
                  value={inlineUnitForm.code}
                  onChange={(e) => setInlineUnitForm({ ...inlineUnitForm, code: e.target.value })}
                />
                <Button type="button" size="sm" variant="primary" onClick={handleCreateInlineUnit}>Save</Button>
              </div>
            )}
          </div>

          {!editingIngredient && (
            <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: '10px' }}>
              <div>
                <label className="text-xs font-bold">3. Current / Opening Quantity</label>
                <input
                  className="input"
                  type="number"
                  step="0.01"
                  min="0"
                  placeholder="e.g. 10 (optional)"
                  value={ingForm.openingQuantity}
                  onChange={(e) => setIngForm({ ...ingForm, openingQuantity: e.target.value })}
                />
              </div>
              <div>
                <label className="text-xs font-bold">4. Total Opening Cost (₹)</label>
                <input
                  className="input"
                  type="number"
                  step="0.01"
                  min="0"
                  placeholder="e.g. 780 (optional)"
                  value={ingForm.openingTotalCost}
                  onChange={(e) => setIngForm({ ...ingForm, openingTotalCost: e.target.value })}
                />
              </div>
            </div>
          )}

          {openingUnitCostPreview && (
            <div style={{ padding: '8px 12px', borderRadius: '8px', background: '#ecfdf5', color: '#065f46', fontSize: '0.84rem' }}>
              Automatically calculated cost per {selectedUnitObj?.name || 'unit'}: <strong>₹{openingUnitCostPreview}</strong>
            </div>
          )}

          <div>
            <label className="text-xs font-bold">5. Low-Stock Alert Quantity</label>
            <input
              className="input"
              type="number"
              step="0.01"
              min="0"
              placeholder="Alert me when stock falls below..."
              value={ingForm.minimumStock}
              onChange={(e) => setIngForm({ ...ingForm, minimumStock: e.target.value })}
            />
          </div>

          {/* Expandable Advanced Settings */}
          <button
            type="button"
            onClick={() => setShowAdvancedIng((v) => !v)}
            style={{
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'space-between',
              padding: '8px 10px',
              borderRadius: '8px',
              border: '1px solid var(--color-border)',
              background: '#f9fafb',
              cursor: 'pointer',
              fontSize: '0.84rem',
              fontWeight: 600
            }}
          >
            <span>Advanced Settings (SKU, Category, Units, Reorder, Expiry)</span>
            {showAdvancedIng ? <ChevronUp size={16} /> : <ChevronDown size={16} />}
          </button>

          {showAdvancedIng && (
            <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: '10px', padding: '10px', border: '1px solid var(--color-border)', borderRadius: '8px' }}>
              <div>
                <label className="text-xs font-bold">Custom SKU</label>
                <input className="input" placeholder="Auto-generated if empty" value={ingForm.sku} onChange={(e) => setIngForm({ ...ingForm, sku: e.target.value })} />
              </div>
              <div>
                <label className="text-xs font-bold">Ingredient Category</label>
                <select className="input" value={ingForm.categoryId} onChange={(e) => setIngForm({ ...ingForm, categoryId: e.target.value })}>
                  <option value="">None</option>
                  {categories.map((c) => <option key={c.id} value={c.id}>{c.name}</option>)}
                </select>
              </div>
              <div>
                <label className="text-xs font-bold">Purchase Unit</label>
                <select className="input" value={ingForm.purchaseUomId} onChange={(e) => setIngForm({ ...ingForm, purchaseUomId: e.target.value })}>
                  <option value="">Same as base unit</option>
                  {uoms.map((u) => <option key={u.id} value={u.id}>{u.name} ({u.code})</option>)}
                </select>
              </div>
              <div>
                <label className="text-xs font-bold">Recipe Consumption Unit</label>
                <select className="input" value={ingForm.recipeUomId} onChange={(e) => setIngForm({ ...ingForm, recipeUomId: e.target.value })}>
                  <option value="">Same as base unit</option>
                  {uoms.map((u) => <option key={u.id} value={u.id}>{u.name} ({u.code})</option>)}
                </select>
              </div>
              <div>
                <label className="text-xs font-bold">Stock Location</label>
                <select className="input" value={ingForm.defaultLocationId} onChange={(e) => setIngForm({ ...ingForm, defaultLocationId: e.target.value })}>
                  {locations.map((l) => <option key={l.id} value={l.id}>{l.name}</option>)}
                </select>
              </div>
              <div>
                <label className="text-xs font-bold">Item Type</label>
                <select className="input" value={ingForm.itemType} onChange={(e) => setIngForm({ ...ingForm, itemType: e.target.value })}>
                  <option value="INGREDIENT">Ingredient</option>
                  <option value="RAW_MATERIAL">Raw Material</option>
                  <option value="PACKAGING">Packaging</option>
                  <option value="RETAIL_GOOD">Retail Item</option>
                </select>
              </div>
              <div>
                <label className="text-xs font-bold">Reorder Level</label>
                <input className="input" type="number" step="0.01" value={ingForm.reorderLevel} onChange={(e) => setIngForm({ ...ingForm, reorderLevel: e.target.value })} />
              </div>
              <div>
                <label className="text-xs font-bold">Reorder Quantity</label>
                <input className="input" type="number" step="0.01" value={ingForm.reorderQuantity} onChange={(e) => setIngForm({ ...ingForm, reorderQuantity: e.target.value })} />
              </div>
              {editingIngredient && (
                <div>
                  <label className="text-xs font-bold">Current Unit Cost (₹)</label>
                  <input className="input" type="number" step="0.01" value={ingForm.currentCost} onChange={(e) => setIngForm({ ...ingForm, currentCost: e.target.value })} />
                </div>
              )}
              <label style={{ display: 'flex', alignItems: 'center', gap: '8px', fontSize: '0.82rem', gridColumn: 'span 2' }}>
                <input type="checkbox" checked={ingForm.trackExpiry} onChange={(e) => setIngForm({ ...ingForm, trackExpiry: e.target.checked })} />
                Track expiry dates &amp; batches
              </label>
            </div>
          )}

          <div style={{ display: 'flex', justifyContent: 'flex-end', gap: '8px', marginTop: '6px' }}>
            <Button type="button" variant="secondary" onClick={() => setIngModalOpen(false)}>Cancel</Button>
            <Button type="submit" variant="primary" disabled={submitting}>
              {submitting ? 'Saving...' : (editingIngredient ? 'Save Changes' : 'Add Ingredient')}
            </Button>
          </div>
        </form>
      </Modal>

      {/* =====================================================================
          INGREDIENT STOCK HISTORY MODAL
          ===================================================================== */}
      <Modal
        isOpen={Boolean(historyModalItem)}
        onClose={() => setHistoryModalItem(null)}
        title={historyModalItem ? `Stock History — ${historyModalItem.name}` : 'Stock History'}
      >
        {historyLoading ? (
          <div style={{ padding: '20px', textAlign: 'center', color: 'var(--color-text-muted)' }}>Loading history...</div>
        ) : historyRows.length === 0 ? (
          <div style={{ padding: '20px', textAlign: 'center', color: 'var(--color-text-muted)' }}>No stock movements recorded for this ingredient yet.</div>
        ) : (
          <TableScrollContainer>
            <table className="admin-table">
              <thead>
                <tr>
                  <th>Date</th>
                  <th>Activity</th>
                  <th className="text-right">Change</th>
                  <th>Notes</th>
                </tr>
              </thead>
              <tbody>
                {historyRows.map((h, idx) => (
                  <tr key={h.id || idx}>
                    <td className="text-xs">{h.created_at ? new Date(h.created_at).toLocaleString() : '—'}</td>
                    <td className="text-xs">{h.movement_type}</td>
                    <td className="text-right mono" style={{ color: Number(h.quantity_change) < 0 ? 'var(--color-danger)' : 'var(--color-success)' }}>
                      {Number(h.quantity_change) > 0 ? `+${Number(h.quantity_change).toFixed(2)}` : Number(h.quantity_change).toFixed(2)}
                    </td>
                    <td className="text-xs">{h.notes || h.reason || '—'}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </TableScrollContainer>
        )}
      </Modal>
    </div>
  );
}

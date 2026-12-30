import React, { useState, useEffect, useCallback } from 'react';
import { Button } from '../common/Button';
import { Modal } from '../common/Modal';
import { Badge } from '../common/Badge';
import { Alert } from '../common/Alert';
import { TableScrollContainer } from '../common/PagePrimitives';
import { api } from '../../services/api';

const DIMENSIONS = ['WEIGHT', 'VOLUME', 'QUANTITY', 'PACKAGING', 'KITCHEN', 'CUSTOM'];
const ITEM_TYPES = ['INGREDIENT', 'RAW_MATERIAL', 'PACKAGED_GOOD', 'PACKAGING', 'INTERMEDIATE'];

export function InventorySetupAndMasters({ activeSection = 'setup', onNavigateSection }) {
  const [setupStatus, setSetupStatus] = useState(null);
  const [uoms, setUoms] = useState([]);
  const [categories, setCategories] = useState([]);
  const [items, setItems] = useState([]);
  const [locations, setLocations] = useState([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState(null);
  const [notice, setNotice] = useState(null);
  const [submitting, setSubmitting] = useState(false);

  // Filters
  const [uomDimFilter, setUomDimFilter] = useState('ALL');
  const [itemSearch, setItemSearch] = useState('');

  // Category modal
  const [catModal, setCatModal] = useState({ open: false, editing: null });
  const [catForm, setCatForm] = useState({ name: '', code: '', description: '' });

  // UOM modal
  const [uomModal, setUomModal] = useState({ open: false, editing: null });
  const [uomForm, setUomForm] = useState({
    name: '',
    code: '',
    symbol: '',
    dimension: 'CUSTOM',
    baseUnitId: '',
    conversionFactor: '1'
  });

  // Ingredient modal
  const [itemModal, setItemModal] = useState({ open: false, editing: null });
  const [itemForm, setItemForm] = useState({
    sku: '',
    name: '',
    categoryId: '',
    uomId: '',
    purchaseUomId: '',
    recipeUomId: '',
    defaultLocationId: '',
    itemType: 'INGREDIENT',
    currentCost: '0',
    minimumStock: '0',
    reorderLevel: '0',
    reorderQuantity: '0',
    trackExpiry: false
  });

  // Conversions modal
  const [convItem, setConvItem] = useState(null);
  const [conversions, setConversions] = useState([]);
  const [convForm, setConvForm] = useState({
    label: '',
    fromUomId: '',
    targetMode: 'UOM',
    toUomId: '',
    toConversionId: '',
    conversionFactor: '1',
    isPurchaseDefault: false,
    isRecipeDefault: false
  });
  const [previewQty, setPreviewQty] = useState('1');
  const [previewSelection, setPreviewSelection] = useState('');
  const [previewResult, setPreviewResult] = useState(null);

  const loadAll = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const [setupRes, uomRes, catRes, itemRes, locRes] = await Promise.all([
        api.inventory.getSetupStatus().catch(() => ({ data: null })),
        api.inventory.listUoms().catch(() => ({ data: [] })),
        api.inventory.listCategories().catch(() => ({ data: [] })),
        api.inventory.listItems({ limit: 100 }).catch(() => ({ data: [] })),
        api.inventory.listLocations().catch(() => ({ data: [] }))
      ]);
      setSetupStatus(setupRes?.data || null);
      setUoms(uomRes?.data || []);
      setCategories(catRes?.data || []);
      setItems(itemRes?.data || []);
      setLocations(locRes?.data || []);
    } catch (err) {
      setError(err.message || 'Failed to load inventory configuration');
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    loadAll();
  }, [loadAll]);

  const loadConversions = useCallback(async (item) => {
    if (!item) return;
    try {
      const res = await api.inventory.listConversions(item.id);
      const list = res?.data || [];
      setConversions(list);
      setPreviewResult(null);
      if (list.length > 0) {
        setPreviewSelection(`CONV:${list[0].id}`);
      } else {
        setPreviewSelection(`UOM:${item.uom_id}`);
      }
    } catch (err) {
      setError(err.message || 'Failed to load ingredient conversions');
    }
  }, []);

  // Setup Wizard Activation
  const handleToggleTracking = async (enabled) => {
    setSubmitting(true);
    setError(null);
    try {
      await api.inventory.activateTracking(enabled);
      setNotice(enabled ? 'Automatic inventory tracking activated.' : 'Automatic inventory tracking paused.');
      await loadAll();
    } catch (err) {
      setError(err.message || 'Failed to update inventory tracking status');
    } finally {
      setSubmitting(false);
    }
  };

  // Categories CRUD
  const handleSeedCategories = async () => {
    setSubmitting(true);
    try {
      await api.inventory.seedStarterCategories();
      setNotice('Starter ingredient categories loaded.');
      await loadAll();
    } catch (err) {
      setError(err.message || 'Failed to load starter categories');
    } finally {
      setSubmitting(false);
    }
  };

  const handleSaveCategory = async () => {
    if (!catForm.name.trim() || (!catModal.editing && !catForm.code.trim())) {
      setError('Category name and code are required.');
      return;
    }
    setSubmitting(true);
    setError(null);
    try {
      if (catModal.editing) {
        await api.inventory.updateCategory(catModal.editing.id, {
          name: catForm.name.trim(),
          description: catForm.description.trim() || null
        });
      } else {
        await api.inventory.createCategory({
          name: catForm.name.trim(),
          code: catForm.code.trim().toUpperCase(),
          description: catForm.description.trim() || null
        });
      }
      setCatModal({ open: false, editing: null });
      await loadAll();
    } catch (err) {
      setError(err.message || 'Failed to save ingredient category');
    } finally {
      setSubmitting(false);
    }
  };

  const handleToggleCategoryActive = async (cat) => {
    try {
      await api.inventory.updateCategory(cat.id, { isActive: !cat.is_active });
      await loadAll();
    } catch (err) {
      setError(err.message || 'Failed to toggle category status');
    }
  };

  const handleDeleteCategory = async (cat) => {
    if (!window.confirm(`Permanently delete ingredient category "${cat.name}"?\n\nThis action cannot be undone.`)) {
      return;
    }
    setError(null);
    try {
      await api.inventory.deleteCategory(cat.id);
      await loadAll();
    } catch (err) {
      setError(err.message || 'Failed to delete ingredient category');
    }
  };

  // UOM CRUD
  const handleSeedUoms = async () => {
    setSubmitting(true);
    try {
      await api.inventory.seedStarterUoms();
      setNotice('Starter measurement units loaded.');
      await loadAll();
    } catch (err) {
      setError(err.message || 'Failed to load starter units');
    } finally {
      setSubmitting(false);
    }
  };

  const handleSaveUom = async () => {
    if (!uomForm.name.trim() || (!uomModal.editing && !uomForm.code.trim())) {
      setError('Unit name and code are required.');
      return;
    }
    setSubmitting(true);
    setError(null);
    try {
      if (uomModal.editing) {
        await api.inventory.updateUom(uomModal.editing.id, {
          name: uomForm.name.trim(),
          symbol: uomForm.symbol.trim() || uomModal.editing.code,
          dimension: uomForm.dimension,
          baseUnitId: uomForm.baseUnitId || null,
          conversionFactor: uomForm.conversionFactor || '1'
        });
      } else {
        await api.inventory.createUom({
          name: uomForm.name.trim(),
          code: uomForm.code.trim().toLowerCase(),
          symbol: uomForm.symbol.trim() || uomForm.code.trim().toLowerCase(),
          dimension: uomForm.dimension,
          baseUnitId: uomForm.baseUnitId || null,
          conversionFactor: uomForm.conversionFactor || '1'
        });
      }
      setUomModal({ open: false, editing: null });
      await loadAll();
    } catch (err) {
      setError(err.message || 'Failed to save measurement unit');
    } finally {
      setSubmitting(false);
    }
  };

  const handleToggleUomActive = async (u) => {
    try {
      await api.inventory.updateUom(u.id, { isActive: !u.is_active });
      await loadAll();
    } catch (err) {
      setError(err.message || 'Failed to toggle unit status');
    }
  };

  const handleDeleteUom = async (u) => {
    if (!window.confirm(`Permanently delete measurement unit "${u.name}"?\n\nThis action cannot be undone.`)) {
      return;
    }
    setError(null);
    try {
      await api.inventory.deleteUom(u.id);
      await loadAll();
    } catch (err) {
      setError(err.message || 'Failed to delete measurement unit');
    }
  };

  // Ingredient CRUD
  const handleSaveItem = async () => {
    if (!itemForm.name.trim() || (!itemModal.editing && (!itemForm.sku.trim() || !itemForm.uomId))) {
      setError('Ingredient name, SKU, and base unit are required.');
      return;
    }
    setSubmitting(true);
    setError(null);
    try {
      if (itemModal.editing) {
        await api.inventory.updateItem(itemModal.editing.id, {
          name: itemForm.name.trim(),
          categoryId: itemForm.categoryId || null,
          purchaseUomId: itemForm.purchaseUomId || itemModal.editing.uom_id,
          recipeUomId: itemForm.recipeUomId || itemModal.editing.uom_id,
          defaultLocationId: itemForm.defaultLocationId || null,
          currentCost: itemForm.currentCost || '0',
          minimumStock: itemForm.minimumStock || '0',
          reorderLevel: itemForm.reorderLevel || '0',
          reorderQuantity: itemForm.reorderQuantity || '0',
          trackExpiry: Boolean(itemForm.trackExpiry)
        });
      } else {
        await api.inventory.createItem(itemForm);
      }
      setItemModal({ open: false, editing: null });
      await loadAll();
    } catch (err) {
      setError(err.message || 'Failed to save ingredient');
    } finally {
      setSubmitting(false);
    }
  };

  // Conversions CRUD & Preview
  const handleAddConversion = async () => {
    if (!convItem || !convForm.fromUomId || !convForm.conversionFactor) {
      setError('Source unit and conversion factor are required.');
      return;
    }
    setSubmitting(true);
    setError(null);
    try {
      await api.inventory.createConversion(convItem.id, {
        label: convForm.label.trim() || null,
        fromUomId: convForm.fromUomId,
        toUomId: convForm.targetMode === 'UOM' ? (convForm.toUomId || convItem.uom_id) : null,
        toConversionId: convForm.targetMode === 'NESTED' ? convForm.toConversionId : null,
        conversionFactor: convForm.conversionFactor,
        isPurchaseDefault: convForm.isPurchaseDefault,
        isRecipeDefault: convForm.isRecipeDefault
      });
      setConvForm({
        label: '',
        fromUomId: '',
        targetMode: 'UOM',
        toUomId: convItem.uom_id,
        toConversionId: '',
        conversionFactor: '1',
        isPurchaseDefault: false,
        isRecipeDefault: false
      });
      await loadConversions(convItem);
      await loadAll();
    } catch (err) {
      setError(err.message || 'Failed to create conversion');
    } finally {
      setSubmitting(false);
    }
  };

  const handlePreviewConversion = async () => {
    if (!convItem || !previewSelection) return;
    setError(null);
    try {
      const [kind, id] = previewSelection.split(':');
      const payload = kind === 'CONV'
        ? { quantity: Number(previewQty || 1), conversionId: id }
        : { quantity: Number(previewQty || 1), fromUomId: id };
      const res = await api.inventory.previewConversion(convItem.id, payload);
      setPreviewResult(res?.data || null);
    } catch (err) {
      setError(err.message || 'Failed to preview conversion');
    }
  };

  const handleDeleteConversion = async (convId) => {
    try {
      await api.inventory.deleteConversion(convId);
      await loadConversions(convItem);
      await loadAll();
    } catch (err) {
      setError(err.message || 'Failed to delete conversion');
    }
  };

  const filteredUoms = uoms.filter((u) => uomDimFilter === 'ALL' || u.dimension === uomDimFilter);
  const filteredItems = items.filter((it) => {
    if (!itemSearch.trim()) return true;
    const q = itemSearch.trim().toLowerCase();
    return it.name.toLowerCase().includes(q) || it.sku.toLowerCase().includes(q);
  });

  if (loading && !setupStatus) {
    return <div className="p-4 text-muted">Loading inventory configuration...</div>;
  }

  const stepTargetMap = {
    measurement_units: 'units',
    ingredient_categories: 'categories',
    ingredients: 'items',
    packaging_conversions: 'items',
    opening_stock: 'items',
    product_recipes: 'recipes',
    low_stock_levels: 'items'
  };

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: '16px' }}>
      {error && <Alert type="danger" message={error} onClose={() => setError(null)} />}
      {notice && <Alert type="success" message={notice} onClose={() => setNotice(null)} />}

      {/* 1. SETUP WIZARD & OVERVIEW */}
      {activeSection === 'setup' && setupStatus && (
        <div className="card" style={{ padding: '20px' }}>
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: '12px', marginBottom: '16px' }}>
            <div>
              <h3 style={{ margin: 0, fontSize: '1.1rem', fontWeight: 700 }}>Initial Inventory Setup Wizard</h3>
              <p className="text-xs text-muted" style={{ margin: '4px 0 0' }}>
                Configure your restaurant&apos;s units, categories, ingredients, and recipes from scratch. POS billing remains active throughout setup.
              </p>
            </div>
            <div style={{ display: 'flex', alignItems: 'center', gap: '10px' }}>
              <Badge variant={setupStatus.inventoryTrackingEnabled ? 'success' : 'warning'}>
                {setupStatus.inventoryTrackingEnabled ? 'Tracking Active' : 'Setup Mode (Non-Blocking)'}
              </Badge>
              {!setupStatus.inventoryTrackingEnabled ? (
                <Button
                  variant="primary"
                  size="sm"
                  disabled={!setupStatus.readyToActivate || submitting}
                  onClick={() => handleToggleTracking(true)}
                >
                  Activate Automatic Tracking
                </Button>
              ) : (
                <Button
                  variant="secondary"
                  size="sm"
                  disabled={submitting}
                  onClick={() => handleToggleTracking(false)}
                >
                  Pause Tracking
                </Button>
              )}
            </div>
          </div>

          {/* Progress Bar */}
          <div style={{ marginBottom: '16px' }}>
            <div style={{ display: 'flex', justifyContent: 'space-between', fontSize: '0.82rem', marginBottom: '6px' }}>
              <span>Setup Progress: {setupStatus.completedSteps} of {setupStatus.totalSteps} steps</span>
              <strong>{setupStatus.progressPercent}%</strong>
            </div>
            <div style={{ height: '8px', background: 'var(--border-color, #e5e7eb)', borderRadius: '999px', overflow: 'hidden' }}>
              <div style={{ width: `${setupStatus.progressPercent}%`, height: '100%', background: 'var(--primary-color, #0f766e)', transition: 'width 0.3s ease' }} />
            </div>
          </div>

          <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(250px, 1fr))', gap: '12px' }}>
            {[
              {
                stage: 'STEP 1 — Create Ingredients',
                desc: 'Measurement units, custom units, categories, ingredients & packaging conversions',
                keys: ['units', 'categories', 'items', 'conversions'],
                actionTarget: 'items',
                actionLabel: 'Manage Ingredients'
              },
              {
                stage: 'STEP 2 — Enter Current Stock',
                desc: 'Opening quantities, opening costs, low-stock alerts & reorder levels',
                keys: ['opening_stock', 'low_stock'],
                actionTarget: 'items',
                actionLabel: 'Enter Stock'
              },
              {
                stage: 'STEP 3 — Configure Menu Recipes',
                desc: 'Link POS menu products to ingredient quantities & recipe costs',
                keys: ['recipes'],
                actionTarget: 'recipes',
                actionLabel: 'Configure Recipes'
              },
              {
                stage: 'STEP 4 — Enable Automatic Tracking',
                desc: 'Review setup, expense categories & activate automatic stock deduction',
                keys: ['expense_categories', 'tracking'],
                actionTarget: null,
                actionLabel: null
              }
            ].map((grp) => {
              const matchedSteps = (setupStatus.steps || []).filter((s) => grp.keys.includes(s.key));
              const doneCount = matchedSteps.filter((s) => s.completed).length;
              const isStageDone = matchedSteps.length > 0 && doneCount === matchedSteps.length;
              return (
                <div
                  key={grp.stage}
                  style={{
                    border: '1px solid var(--border-color, #e5e7eb)',
                    borderRadius: '10px',
                    padding: '14px',
                    display: 'flex',
                    flexDirection: 'column',
                    justifyContent: 'space-between',
                    gap: '10px',
                    background: isStageDone ? 'rgba(16, 185, 129, 0.06)' : 'transparent'
                  }}
                >
                  <div>
                    <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: '8px' }}>
                      <span style={{ fontSize: '0.9rem', fontWeight: 700 }}>{grp.stage}</span>
                      <Badge variant={isStageDone ? 'success' : 'secondary'}>{isStageDone ? 'Ready' : 'Optional / Pending'}</Badge>
                    </div>
                    <p className="text-xs text-muted" style={{ margin: '6px 0 0' }}>{grp.desc}</p>
                    <div style={{ display: 'flex', flexWrap: 'wrap', gap: '6px', marginTop: '8px' }}>
                      {matchedSteps.map((st) => (
                        <button
                          key={st.key}
                          type="button"
                          onClick={() => stepTargetMap[st.key] && onNavigateSection && onNavigateSection(stepTargetMap[st.key])}
                          style={{
                            border: '1px solid var(--border-color, #e5e7eb)',
                            background: st.completed ? '#ecfdf5' : '#f9fafb',
                            color: st.completed ? '#065f46' : '#374151',
                            borderRadius: '999px',
                            padding: '3px 8px',
                            fontSize: '0.73rem',
                            cursor: stepTargetMap[st.key] ? 'pointer' : 'default'
                          }}
                        >
                          {st.completed ? '✓ ' : ''}{st.title}
                        </button>
                      ))}
                    </div>
                  </div>
                  {grp.actionTarget && onNavigateSection && (
                    <Button size="sm" variant="secondary" onClick={() => onNavigateSection(grp.actionTarget)}>
                      {grp.actionLabel}
                    </Button>
                  )}
                </div>
              );
            })}
          </div>
        </div>
      )}

      {/* 2. INGREDIENT CATEGORIES */}
      {activeSection === 'categories' && (
        <div className="card" style={{ padding: '20px' }}>
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: '10px', marginBottom: '14px' }}>
            <div>
              <h3 style={{ margin: 0, fontSize: '1.05rem', fontWeight: 700 }}>Ingredient Categories</h3>
              <p className="text-xs text-muted" style={{ margin: '2px 0 0' }}>Organize raw materials, dairy, coffee, packaging, and kitchen staples.</p>
            </div>
            <div style={{ display: 'flex', gap: '8px' }}>
              <Button variant="secondary" size="sm" disabled={submitting} onClick={handleSeedCategories}>
                Load Starter Categories
              </Button>
              <Button
                variant="primary"
                size="sm"
                onClick={() => {
                  setCatForm({ name: '', code: '', description: '' });
                  setCatModal({ open: true, editing: null });
                }}
              >
                + Add Category
              </Button>
            </div>
          </div>

          <TableScrollContainer>
            <table className="table">
              <thead>
                <tr>
                  <th>Name</th>
                  <th>Code</th>
                  <th>Description</th>
                  <th>Status</th>
                  <th style={{ textAlign: 'right' }}>Actions</th>
                </tr>
              </thead>
              <tbody>
                {categories.length === 0 ? (
                  <tr><td colSpan="5" className="text-muted text-center">No ingredient categories yet. Add one or load starter categories.</td></tr>
                ) : categories.map((c) => (
                  <tr key={c.id}>
                    <td style={{ fontWeight: 600 }}>{c.name}</td>
                    <td><code>{c.code}</code></td>
                    <td className="text-xs text-muted">{c.description || '—'}</td>
                    <td><Badge variant={c.is_active ? 'success' : 'secondary'}>{c.is_active ? 'Active' : 'Inactive'}</Badge></td>
                    <td style={{ textAlign: 'right', display: 'flex', gap: '6px', justifyContent: 'flex-end' }}>
                      <Button
                        size="sm"
                        variant="secondary"
                        onClick={() => {
                          setCatForm({ name: c.name, code: c.code, description: c.description || '' });
                          setCatModal({ open: true, editing: c });
                        }}
                      >
                        Edit
                      </Button>
                      <Button size="sm" variant="secondary" onClick={() => handleToggleCategoryActive(c)}>
                        {c.is_active ? 'Deactivate' : 'Activate'}
                      </Button>
                      <Button
                        size="sm"
                        variant="danger"
                        onClick={() => handleDeleteCategory(c)}
                        style={{ background: '#FEE2E2', color: '#DC2626', border: '1px solid #FECACA' }}
                        title={`Delete category ${c.name}`}
                      >
                        Delete
                      </Button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </TableScrollContainer>
        </div>
      )}

      {/* 3. MEASUREMENT UNITS */}
      {activeSection === 'units' && (
        <div className="card" style={{ padding: '20px' }}>
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: '10px', marginBottom: '14px' }}>
            <div>
              <h3 style={{ margin: 0, fontSize: '1.05rem', fontWeight: 700 }}>Measurement Units</h3>
              <p className="text-xs text-muted" style={{ margin: '2px 0 0' }}>Weight, Volume, Quantity, Packaging, Kitchen, and Custom measurement units.</p>
            </div>
            <div style={{ display: 'flex', gap: '8px', flexWrap: 'wrap' }}>
              <select className="input" style={{ width: 'auto', padding: '6px 10px' }} value={uomDimFilter} onChange={(e) => setUomDimFilter(e.target.value)}>
                <option value="ALL">All Dimensions</option>
                {DIMENSIONS.map((d) => <option key={d} value={d}>{d}</option>)}
              </select>
              <Button variant="secondary" size="sm" disabled={submitting} onClick={handleSeedUoms}>
                Load Starter Units
              </Button>
              <Button
                variant="primary"
                size="sm"
                onClick={() => {
                  setUomForm({ name: '', code: '', symbol: '', dimension: 'CUSTOM', baseUnitId: '', conversionFactor: '1' });
                  setUomModal({ open: true, editing: null });
                }}
              >
                + Add Unit
              </Button>
            </div>
          </div>

          <TableScrollContainer>
            <table className="table">
              <thead>
                <tr>
                  <th>Unit Name</th>
                  <th>Code / Symbol</th>
                  <th>Dimension</th>
                  <th>Standard Conversion</th>
                  <th>Status</th>
                  <th style={{ textAlign: 'right' }}>Actions</th>
                </tr>
              </thead>
              <tbody>
                {filteredUoms.length === 0 ? (
                  <tr><td colSpan="6" className="text-muted text-center">No measurement units found.</td></tr>
                ) : filteredUoms.map((u) => (
                  <tr key={u.id}>
                    <td style={{ fontWeight: 600 }}>{u.name}</td>
                    <td><code>{u.code}</code> ({u.symbol || u.code})</td>
                    <td><Badge variant="secondary">{u.dimension}</Badge></td>
                    <td className="text-xs">
                      {u.base_unit_id ? `1 ${u.code} = ${Number(u.conversion_factor)} ${u.base_unit_code}` : 'Base Unit'}
                    </td>
                    <td><Badge variant={u.is_active ? 'success' : 'secondary'}>{u.is_active ? 'Active' : 'Inactive'}</Badge></td>
                    <td style={{ textAlign: 'right', display: 'flex', gap: '6px', justifyContent: 'flex-end' }}>
                      <Button
                        size="sm"
                        variant="secondary"
                        onClick={() => {
                          setUomForm({
                            name: u.name,
                            code: u.code,
                            symbol: u.symbol || u.code,
                            dimension: u.dimension || 'CUSTOM',
                            baseUnitId: u.base_unit_id || '',
                            conversionFactor: String(u.conversion_factor || '1')
                          });
                          setUomModal({ open: true, editing: u });
                        }}
                      >
                        Edit
                      </Button>
                      <Button size="sm" variant="secondary" onClick={() => handleToggleUomActive(u)}>
                        {u.is_active ? 'Deactivate' : 'Activate'}
                      </Button>
                      <Button
                        size="sm"
                        variant="danger"
                        onClick={() => handleDeleteUom(u)}
                        style={{ background: '#FEE2E2', color: '#DC2626', border: '1px solid #FECACA' }}
                        title={`Delete unit ${u.name}`}
                      >
                        Delete
                      </Button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </TableScrollContainer>
        </div>
      )}

      {/* 4. INGREDIENTS MASTER & PACKAGING CONVERSIONS */}
      {activeSection === 'items' && (
        <div className="card" style={{ padding: '20px' }}>
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: '10px', marginBottom: '14px' }}>
            <div>
              <h3 style={{ margin: 0, fontSize: '1.05rem', fontWeight: 700 }}>Ingredient Master &amp; Packaging Conversions</h3>
              <p className="text-xs text-muted" style={{ margin: '2px 0 0' }}>Manage ingredients, base/purchase/recipe units, and ingredient-specific package sizes.</p>
            </div>
            <div style={{ display: 'flex', gap: '8px', flexWrap: 'wrap' }}>
              <input
                className="input"
                style={{ width: '210px', padding: '6px 10px' }}
                placeholder="Search ingredient or SKU..."
                value={itemSearch}
                onChange={(e) => setItemSearch(e.target.value)}
              />
              <Button
                variant="primary"
                size="sm"
                onClick={() => {
                  const defUom = uoms[0]?.id || '';
                  setItemForm({
                    sku: '',
                    name: '',
                    categoryId: categories[0]?.id || '',
                    uomId: defUom,
                    purchaseUomId: defUom,
                    recipeUomId: defUom,
                    defaultLocationId: locations.find((l) => l.is_default)?.id || locations[0]?.id || '',
                    itemType: 'INGREDIENT',
                    currentCost: '0',
                    minimumStock: '0',
                    reorderLevel: '0',
                    reorderQuantity: '0',
                    trackExpiry: false
                  });
                  setItemModal({ open: true, editing: null });
                }}
              >
                + Add Ingredient
              </Button>
            </div>
          </div>

          <TableScrollContainer>
            <table className="table">
              <thead>
                <tr>
                  <th>SKU</th>
                  <th>Ingredient</th>
                  <th>Category</th>
                  <th>Units (Base / Buy / Recipe)</th>
                  <th>On Hand</th>
                  <th>Min / Reorder</th>
                  <th>Cost / Base</th>
                  <th>Conversions</th>
                  <th style={{ textAlign: 'right' }}>Actions</th>
                </tr>
              </thead>
              <tbody>
                {filteredItems.length === 0 ? (
                  <tr><td colSpan="9" className="text-muted text-center">No ingredients configured yet.</td></tr>
                ) : filteredItems.map((it) => (
                  <tr key={it.id}>
                    <td><code>{it.sku}</code></td>
                    <td style={{ fontWeight: 600 }}>{it.name}</td>
                    <td className="text-xs">{it.category_name || '—'}</td>
                    <td className="text-xs">
                      <code>{it.uom_code}</code> / <code>{it.purchase_uom_code || it.uom_code}</code> / <code>{it.recipe_uom_code || it.uom_code}</code>
                    </td>
                    <td>{Number(it.total_on_hand || 0).toFixed(2)} {it.uom_code}</td>
                    <td className="text-xs">{Number(it.minimum_stock || 0)} / {Number(it.reorder_quantity || 0)}</td>
                    <td>₹{Number(it.current_cost || 0).toFixed(2)}</td>
                    <td>
                      <Button
                        size="sm"
                        variant="secondary"
                        onClick={() => {
                          setConvItem(it);
                          setConvForm({
                            label: '',
                            fromUomId: uoms.find((u) => u.dimension === 'PACKAGING')?.id || uoms[0]?.id || '',
                            targetMode: 'UOM',
                            toUomId: it.uom_id,
                            toConversionId: '',
                            conversionFactor: '1',
                            isPurchaseDefault: false,
                            isRecipeDefault: false
                          });
                          loadConversions(it);
                        }}
                      >
                        Manage ({it.conversions_count || 0})
                      </Button>
                    </td>
                    <td style={{ textAlign: 'right' }}>
                      <Button
                        size="sm"
                        variant="secondary"
                        onClick={() => {
                          setItemForm({
                            sku: it.sku,
                            name: it.name,
                            categoryId: it.category_id || '',
                            uomId: it.uom_id,
                            purchaseUomId: it.purchase_uom_id || it.uom_id,
                            recipeUomId: it.recipe_uom_id || it.uom_id,
                            defaultLocationId: it.default_location_id || '',
                            itemType: it.item_type,
                            currentCost: String(it.current_cost || '0'),
                            minimumStock: String(it.minimum_stock || '0'),
                            reorderLevel: String(it.reorder_level || '0'),
                            reorderQuantity: String(it.reorder_quantity || '0'),
                            trackExpiry: Boolean(it.track_expiry)
                          });
                          setItemModal({ open: true, editing: it });
                        }}
                      >
                        Edit
                      </Button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </TableScrollContainer>
        </div>
      )}

      {/* CATEGORY MODAL */}
      <Modal
        isOpen={catModal.open}
        onClose={() => setCatModal({ open: false, editing: null })}
        title={catModal.editing ? 'Edit Ingredient Category' : 'Add Ingredient Category'}
        footer={
          <>
            <Button variant="secondary" onClick={() => setCatModal({ open: false, editing: null })}>Cancel</Button>
            <Button variant="primary" disabled={submitting} onClick={handleSaveCategory}>Save</Button>
          </>
        }
      >
        <div style={{ display: 'flex', flexDirection: 'column', gap: '12px' }}>
          <div>
            <label className="text-xs font-bold">Category Name *</label>
            <input className="input" value={catForm.name} onChange={(e) => setCatForm({ ...catForm, name: e.target.value })} placeholder="e.g. Dairy Products" />
          </div>
          {!catModal.editing && (
            <div>
              <label className="text-xs font-bold">Code *</label>
              <input className="input" value={catForm.code} onChange={(e) => setCatForm({ ...catForm, code: e.target.value })} placeholder="e.g. DAIRY" />
            </div>
          )}
          <div>
            <label className="text-xs font-bold">Description</label>
            <input className="input" value={catForm.description} onChange={(e) => setCatForm({ ...catForm, description: e.target.value })} placeholder="Optional description" />
          </div>
        </div>
      </Modal>

      {/* UOM MODAL */}
      <Modal
        isOpen={uomModal.open}
        onClose={() => setUomModal({ open: false, editing: null })}
        title={uomModal.editing ? 'Edit Measurement Unit' : 'Add Measurement Unit'}
        footer={
          <>
            <Button variant="secondary" onClick={() => setUomModal({ open: false, editing: null })}>Cancel</Button>
            <Button variant="primary" disabled={submitting} onClick={handleSaveUom}>Save</Button>
          </>
        }
      >
        <div style={{ display: 'flex', flexDirection: 'column', gap: '12px' }}>
          <div>
            <label className="text-xs font-bold">Unit Name *</label>
            <input className="input" value={uomForm.name} onChange={(e) => setUomForm({ ...uomForm, name: e.target.value })} placeholder="e.g. Kilogram" />
          </div>
          {!uomModal.editing && (
            <div>
              <label className="text-xs font-bold">Code *</label>
              <input className="input" value={uomForm.code} onChange={(e) => setUomForm({ ...uomForm, code: e.target.value })} placeholder="e.g. kg" />
            </div>
          )}
          <div>
            <label className="text-xs font-bold">Symbol</label>
            <input className="input" value={uomForm.symbol} onChange={(e) => setUomForm({ ...uomForm, symbol: e.target.value })} placeholder="e.g. kg" />
          </div>
          <div>
            <label className="text-xs font-bold">Dimension *</label>
            <select className="input" value={uomForm.dimension} onChange={(e) => setUomForm({ ...uomForm, dimension: e.target.value })}>
              {DIMENSIONS.map((d) => <option key={d} value={d}>{d}</option>)}
            </select>
          </div>
          <div>
            <label className="text-xs font-bold">Compatible Base Unit (Optional)</label>
            <select className="input" value={uomForm.baseUnitId} onChange={(e) => setUomForm({ ...uomForm, baseUnitId: e.target.value })}>
              <option value="">None (Base Unit)</option>
              {uoms.filter((u) => !uomModal.editing || u.id !== uomModal.editing.id).map((u) => (
                <option key={u.id} value={u.id}>{u.name} ({u.code})</option>
              ))}
            </select>
          </div>
          {uomForm.baseUnitId && (
            <div>
              <label className="text-xs font-bold">Conversion Factor to Base Unit *</label>
              <input className="input" type="number" step="0.000001" value={uomForm.conversionFactor} onChange={(e) => setUomForm({ ...uomForm, conversionFactor: e.target.value })} />
            </div>
          )}
        </div>
      </Modal>

      {/* INGREDIENT MODAL */}
      <Modal
        isOpen={itemModal.open}
        onClose={() => setItemModal({ open: false, editing: null })}
        title={itemModal.editing ? 'Edit Ingredient' : 'Add Ingredient'}
        footer={
          <>
            <Button variant="secondary" onClick={() => setItemModal({ open: false, editing: null })}>Cancel</Button>
            <Button variant="primary" disabled={submitting} onClick={handleSaveItem}>Save Ingredient</Button>
          </>
        }
      >
        <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: '10px' }}>
          <div>
            <label className="text-xs font-bold">Ingredient Name *</label>
            <input className="input" value={itemForm.name} onChange={(e) => setItemForm({ ...itemForm, name: e.target.value })} placeholder="e.g. Coffee Beans" />
          </div>
          <div>
            <label className="text-xs font-bold">Unique Code / SKU *</label>
            <input className="input" disabled={Boolean(itemModal.editing)} value={itemForm.sku} onChange={(e) => setItemForm({ ...itemForm, sku: e.target.value })} placeholder="e.g. ING-COFFEE-01" />
          </div>
          <div>
            <label className="text-xs font-bold">Category</label>
            <select className="input" value={itemForm.categoryId} onChange={(e) => setItemForm({ ...itemForm, categoryId: e.target.value })}>
              <option value="">Uncategorized</option>
              {categories.map((c) => <option key={c.id} value={c.id}>{c.name}</option>)}
            </select>
          </div>
          <div>
            <label className="text-xs font-bold">Item Type</label>
            <select className="input" disabled={Boolean(itemModal.editing)} value={itemForm.itemType} onChange={(e) => setItemForm({ ...itemForm, itemType: e.target.value })}>
              {ITEM_TYPES.map((t) => <option key={t} value={t}>{t}</option>)}
            </select>
          </div>
          <div>
            <label className="text-xs font-bold">Base Stock Unit *</label>
            <select className="input" disabled={Boolean(itemModal.editing)} value={itemForm.uomId} onChange={(e) => setItemForm({ ...itemForm, uomId: e.target.value })}>
              {uoms.map((u) => <option key={u.id} value={u.id}>{u.name} ({u.code})</option>)}
            </select>
          </div>
          <div>
            <label className="text-xs font-bold">Purchase Unit</label>
            <select className="input" value={itemForm.purchaseUomId} onChange={(e) => setItemForm({ ...itemForm, purchaseUomId: e.target.value })}>
              {uoms.map((u) => <option key={u.id} value={u.id}>{u.name} ({u.code})</option>)}
            </select>
          </div>
          <div>
            <label className="text-xs font-bold">Recipe Consumption Unit</label>
            <select className="input" value={itemForm.recipeUomId} onChange={(e) => setItemForm({ ...itemForm, recipeUomId: e.target.value })}>
              {uoms.map((u) => <option key={u.id} value={u.id}>{u.name} ({u.code})</option>)}
            </select>
          </div>
          <div>
            <label className="text-xs font-bold">Stock Location</label>
            <select className="input" value={itemForm.defaultLocationId} onChange={(e) => setItemForm({ ...itemForm, defaultLocationId: e.target.value })}>
              <option value="">Default Store</option>
              {locations.map((l) => <option key={l.id} value={l.id}>{l.name}</option>)}
            </select>
          </div>
          <div>
            <label className="text-xs font-bold">Cost per Base Unit (₹)</label>
            <input className="input" type="number" step="0.0001" value={itemForm.currentCost} onChange={(e) => setItemForm({ ...itemForm, currentCost: e.target.value })} />
          </div>
          <div>
            <label className="text-xs font-bold">Minimum Stock Level</label>
            <input className="input" type="number" step="0.01" value={itemForm.minimumStock} onChange={(e) => setItemForm({ ...itemForm, minimumStock: e.target.value })} />
          </div>
          <div>
            <label className="text-xs font-bold">Reorder Level</label>
            <input className="input" type="number" step="0.01" value={itemForm.reorderLevel} onChange={(e) => setItemForm({ ...itemForm, reorderLevel: e.target.value })} />
          </div>
          <div>
            <label className="text-xs font-bold">Reorder Quantity</label>
            <input className="input" type="number" step="0.01" value={itemForm.reorderQuantity} onChange={(e) => setItemForm({ ...itemForm, reorderQuantity: e.target.value })} />
          </div>
        </div>
        <label style={{ display: 'flex', alignItems: 'center', gap: '8px', marginTop: '12px', fontSize: '0.84rem' }}>
          <input type="checkbox" checked={itemForm.trackExpiry} onChange={(e) => setItemForm({ ...itemForm, trackExpiry: e.target.checked })} />
          <span>Track batch &amp; expiry dates for this ingredient</span>
        </label>
      </Modal>

      {/* INGREDIENT CONVERSIONS MODAL */}
      <Modal
        isOpen={Boolean(convItem)}
        onClose={() => setConvItem(null)}
        title={convItem ? `Packaging & Kitchen Conversions — ${convItem.name} (Base: ${convItem.uom_code})` : 'Conversions'}
        footer={<Button variant="secondary" onClick={() => setConvItem(null)}>Close</Button>}
      >
        {convItem && (
          <div style={{ display: 'flex', flexDirection: 'column', gap: '14px' }}>
            <div style={{ border: '1px solid var(--border-color, #e5e7eb)', borderRadius: '8px', padding: '12px' }}>
              <div className="text-xs font-bold" style={{ marginBottom: '8px' }}>Easy Packaging Conversion</div>
              <div style={{ fontSize: '0.82rem', color: '#374151', marginBottom: '8px' }}>
                I purchase <strong>{convItem.name}</strong> in:
              </div>
              <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: '8px' }}>
                <select className="input" value={convForm.fromUomId} onChange={(e) => setConvForm({ ...convForm, fromUomId: e.target.value })}>
                  <option value="">Select purchase unit (e.g. Packet, Bag)...</option>
                  {uoms.map((u) => <option key={u.id} value={u.id}>{u.name} ({u.code})</option>)}
                </select>
                <input
                  className="input"
                  placeholder="Optional label (e.g. 500ml Packet)"
                  value={convForm.label}
                  onChange={(e) => setConvForm({ ...convForm, label: e.target.value })}
                />
                <div style={{ gridColumn: '1 / -1', fontSize: '0.82rem', color: '#374151' }}>
                  Each <strong>{uoms.find((u) => u.id === convForm.fromUomId)?.name || 'package'}</strong> contains:
                </div>
                <input
                  className="input"
                  type="number"
                  step="0.000001"
                  placeholder="Amount (e.g. 500)"
                  value={convForm.conversionFactor}
                  onChange={(e) => setConvForm({ ...convForm, conversionFactor: e.target.value })}
                />
                <select className="input" value={convForm.targetMode} onChange={(e) => setConvForm({ ...convForm, targetMode: e.target.value })}>
                  <option value="UOM">Equals Target Unit</option>
                  {conversions.length > 0 && <option value="NESTED">Equals Nested Package</option>}
                </select>
                {convForm.targetMode === 'UOM' ? (
                  <select className="input" value={convForm.toUomId} onChange={(e) => setConvForm({ ...convForm, toUomId: e.target.value })}>
                    {uoms.map((u) => <option key={u.id} value={u.id}>{u.name} ({u.code})</option>)}
                  </select>
                ) : (
                  <select className="input" value={convForm.toConversionId} onChange={(e) => setConvForm({ ...convForm, toConversionId: e.target.value })}>
                    <option value="">Select Parent Package...</option>
                    {conversions.map((c) => (
                      <option key={c.id} value={c.id}>{c.label || c.from_uom_name} ({Number(c.resolved_base_factor)} {convItem.uom_code})</option>
                    ))}
                  </select>
                )}
                <Button variant="primary" size="sm" disabled={submitting} onClick={handleAddConversion}>+ Save Conversion</Button>
              </div>
              {convForm.fromUomId && Number(convForm.conversionFactor || 0) > 0 && convForm.targetMode === 'UOM' && (
                <div style={{ marginTop: '8px', padding: '6px 10px', borderRadius: '6px', background: '#ecfdf5', color: '#065f46', fontSize: '0.8rem' }}>
                  Therefore: <strong>1 {uoms.find((u) => u.id === convForm.fromUomId)?.name} = {convForm.conversionFactor} {uoms.find((u) => u.id === convForm.toUomId)?.code || ''}</strong>
                </div>
              )}
            </div>

            <div>
              <div className="text-xs font-bold" style={{ marginBottom: '6px' }}>Configured Conversions</div>
              {conversions.length === 0 ? (
                <div className="text-xs text-muted">No ingredient-specific conversions configured yet.</div>
              ) : (
                <table className="table">
                  <thead>
                    <tr>
                      <th>Package / Label</th>
                      <th>Definition</th>
                      <th>Base Equivalent</th>
                      <th></th>
                    </tr>
                  </thead>
                  <tbody>
                    {conversions.map((c) => (
                      <tr key={c.id}>
                        <td style={{ fontWeight: 600 }}>{c.label || c.from_uom_name}</td>
                        <td className="text-xs">
                          1 {c.from_uom_code} = {Number(c.conversion_factor)} {c.to_conversion_label || c.to_uom_code}
                        </td>
                        <td className="text-xs"><strong>{Number(c.resolved_base_factor || 0)} {convItem.uom_code}</strong></td>
                        <td style={{ textAlign: 'right' }}>
                          <Button size="sm" variant="secondary" onClick={() => handleDeleteConversion(c.id)}>Remove</Button>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              )}
            </div>

            {/* Live Preview Calculator */}
            <div style={{ border: '1px solid var(--border-color, #e5e7eb)', borderRadius: '8px', padding: '12px', background: 'rgba(15, 118, 110, 0.04)' }}>
              <div className="text-xs font-bold" style={{ marginBottom: '6px' }}>Preview Conversion Calculator</div>
              <div style={{ display: 'flex', gap: '8px', alignItems: 'center', flexWrap: 'wrap' }}>
                <input className="input" style={{ width: '90px' }} type="number" step="0.01" value={previewQty} onChange={(e) => setPreviewQty(e.target.value)} />
                <select className="input" style={{ flex: 1, minWidth: '160px' }} value={previewSelection} onChange={(e) => setPreviewSelection(e.target.value)}>
                  <option value={`UOM:${convItem.uom_id}`}>{convItem.uom_name} ({convItem.uom_code})</option>
                  {conversions.map((c) => (
                    <option key={c.id} value={`CONV:${c.id}`}>{c.label || c.from_uom_name} ({c.from_uom_code})</option>
                  ))}
                </select>
                <Button size="sm" variant="secondary" onClick={handlePreviewConversion}>Calculate</Button>
              </div>
              {previewResult && (
                <div className="text-xs" style={{ marginTop: '8px' }}>
                  Result: <strong>{Number(previewResult.baseQuantity)} {previewResult.baseUomCode}</strong> (factor: {Number(previewResult.conversionFactor)})
                </div>
              )}
            </div>
          </div>
        )}
      </Modal>
    </div>
  );
}

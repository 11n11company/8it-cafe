import React, { useState, useEffect, useCallback } from 'react';
import QRCode from 'qrcode';
import { jsPDF } from 'jspdf';
import { api } from '../../services/api';
import { Button } from '../common/Button';
import { Alert } from '../common/Alert';
import { Modal } from '../common/Modal';
import { QrCode, RefreshCw, Download, FileDown, Eye, Settings as SettingsIcon, UtensilsCrossed, FolderTree } from 'lucide-react';

export function DigitalMenuAdmin({ onOpenProductsTab = null }) {
  const [subTab, setSubTab] = useState('menu'); // 'menu' | 'categories' | 'qr' | 'settings'
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState(null);
  const [notice, setNotice] = useState(null);

  const [catalog, setCatalog] = useState({ categories: [], products: [] });
  const [qrTables, setQrTables] = useState([]);
  const [qrDataUrls, setQrDataUrls] = useState({});
  const [settings, setSettings] = useState({
    digitalOrderingEnabled: true,
    browseOnlyMode: false,
    brandName: "Seri's Hub & 8it Cafe",
    logoUrl: '',
    orderingInstructions: '',
    pendingRequestExpiryMinutes: 30
  });

  const [search, setSearch] = useState('');
  const [savingId, setSavingId] = useState(null);
  const [previewQrTable, setPreviewQrTable] = useState(null);
  const [savingSettings, setSavingSettings] = useState(false);

  const originUrl = typeof window !== 'undefined' ? window.location.origin : '';

  const loadAll = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const [catRes, qrRes, setRes] = await Promise.all([
        api.digitalMenu.getCatalog(),
        api.digitalMenu.listQrCodes(),
        api.digitalMenu.getSettings()
      ]);
      setCatalog(catRes?.data || { categories: [], products: [] });
      const tablesList = qrRes?.data || [];
      setQrTables(tablesList);
      if (setRes?.data) setSettings(setRes.data);

      // Pre-render QR data URLs in browser for instant preview & PDF export
      const urls = {};
      await Promise.all(tablesList.map(async (t) => {
        try {
          urls[t.id] = await QRCode.toDataURL(`${originUrl}/menu/${t.qrToken}`, { width: 320, margin: 2 });
        } catch {
          // ignore
        }
      }));
      setQrDataUrls(urls);
    } catch (err) {
      setError(err.message || 'Failed to load digital menu data.');
    } finally {
      setLoading(false);
    }
  }, [originUrl]);

  useEffect(() => {
    loadAll();
  }, [loadAll]);

  const handleUpdateProduct = async (productId, patch) => {
    setSavingId(productId);
    setError(null);
    try {
      await api.digitalMenu.updateItem(productId, patch);
      setCatalog((prev) => ({
        ...prev,
        products: prev.products.map((p) => (p.id === productId ? { ...p, ...patch } : p))
      }));
      setNotice('Menu item updated.');
    } catch (err) {
      setError(err.message || 'Failed to update menu item.');
    } finally {
      setSavingId(null);
    }
  };

  const handleUpdateCategory = async (categoryId, patch) => {
    setSavingId(categoryId);
    setError(null);
    try {
      await api.digitalMenu.updateCategory(categoryId, patch);
      setCatalog((prev) => ({
        ...prev,
        categories: prev.categories.map((c) => (c.id === categoryId ? { ...c, ...patch } : c))
      }));
      setNotice('Category updated.');
    } catch (err) {
      setError(err.message || 'Failed to update category.');
    } finally {
      setSavingId(null);
    }
  };

  const handleToggleQr = async (table) => {
    setSavingId(table.id);
    setError(null);
    try {
      const res = await api.digitalMenu.toggleQr(table.id, !table.qrEnabled);
      setQrTables((prev) => prev.map((t) => (t.id === table.id ? { ...t, qrEnabled: res.data.qrEnabled } : t)));
      setNotice(`Table ${table.tableNumber} QR ${res.data.qrEnabled ? 'enabled' : 'disabled'}.`);
    } catch (err) {
      setError(err.message || 'Failed to toggle QR code.');
    } finally {
      setSavingId(null);
    }
  };

  const handleRegenerateQr = async (table) => {
    if (!window.confirm(`Regenerate QR code for Table ${table.tableNumber}? The old printed QR sticker will stop working immediately.`)) return;
    setSavingId(table.id);
    setError(null);
    try {
      const res = await api.digitalMenu.regenerateQr(table.id);
      const newToken = res.data.qrToken;
      const newUrl = await QRCode.toDataURL(`${originUrl}/menu/${newToken}`, { width: 320, margin: 2 });
      setQrTables((prev) => prev.map((t) => (t.id === table.id ? { ...t, qrToken: newToken, qrEnabled: true } : t)));
      setQrDataUrls((prev) => ({ ...prev, [table.id]: newUrl }));
      setNotice(`Table ${table.tableNumber} QR regenerated.`);
    } catch (err) {
      setError(err.message || 'Failed to regenerate QR.');
    } finally {
      setSavingId(null);
    }
  };

  const downloadQrPng = async (table) => {
    const dataUrl = qrDataUrls[table.id] || await QRCode.toDataURL(`${originUrl}/menu/${table.qrToken}`, { width: 600, margin: 2 });
    const a = document.createElement('a');
    a.href = dataUrl;
    a.download = `table-${table.tableNumber}-qr.png`;
    a.click();
  };

  const downloadQrSvg = async (table) => {
    const svg = await QRCode.toString(`${originUrl}/menu/${table.qrToken}`, { type: 'svg', margin: 2, width: 400 });
    const blob = new Blob([svg], { type: 'image/svg+xml' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `table-${table.tableNumber}-qr.svg`;
    a.click();
    URL.revokeObjectURL(url);
  };

  const downloadAllQrPdf = async () => {
    if (qrTables.length === 0) return;
    const doc = new jsPDF({ orientation: 'portrait', unit: 'mm', format: 'a4' });
    const cols = 2;
    const rows = 2;
    const cardW = 85;
    const cardH = 120;
    const marginX = 15;
    const marginY = 18;
    const gapX = 10;
    const gapY = 12;

    for (let idx = 0; idx < qrTables.length; idx++) {
      if (idx > 0 && idx % (cols * rows) === 0) doc.addPage();
      const pos = idx % (cols * rows);
      const col = pos % cols;
      const row = Math.floor(pos / cols);
      const x = marginX + col * (cardW + gapX);
      const y = marginY + row * (cardH + gapY);
      const t = qrTables[idx];
      const qrImg = qrDataUrls[t.id] || await QRCode.toDataURL(`${originUrl}/menu/${t.qrToken}`, { width: 400, margin: 2 });

      doc.setDrawColor(10, 61, 41);
      doc.setLineWidth(0.5);
      doc.roundedRect(x, y, cardW, cardH, 4, 4);

      doc.setFontSize(12);
      doc.setTextColor(10, 61, 41);
      doc.text(settings.brandName || "Seri's Hub & 8it Cafe", x + cardW / 2, y + 12, { align: 'center' });

      doc.setFontSize(18);
      doc.setTextColor(15, 23, 42);
      doc.text(`TABLE ${t.tableNumber}`, x + cardW / 2, y + 23, { align: 'center' });

      doc.addImage(qrImg, 'PNG', x + 12.5, y + 28, 60, 60);

      doc.setFontSize(10);
      doc.setTextColor(51, 65, 85);
      doc.text('Scan to View Menu & Order', x + cardW / 2, y + 98, { align: 'center' });

      doc.setFontSize(7.5);
      doc.setTextColor(100, 116, 139);
      doc.text(`${originUrl}/menu/${t.qrToken.slice(0, 12)}...`, x + cardW / 2, y + 108, { align: 'center' });
    }

    doc.save('table-qr-cards.pdf');
    setNotice('Downloaded printable PDF with all table QR cards.');
  };

  const handleSaveSettings = async (e) => {
    e.preventDefault();
    setSavingSettings(true);
    setError(null);
    try {
      const res = await api.digitalMenu.updateSettings(settings);
      if (res?.data) setSettings(res.data);
      setNotice('Digital Menu settings saved.');
    } catch (err) {
      setError(err.message || 'Failed to save settings.');
    } finally {
      setSavingSettings(false);
    }
  };

  const filteredProducts = catalog.products.filter((p) =>
    !search.trim() || p.name.toLowerCase().includes(search.toLowerCase()) || (p.categoryName || '').toLowerCase().includes(search.toLowerCase())
  );

  return (
    <div className="saas-orders-view">
      <div className="saas-page-header" style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: '12px' }}>
        <div>
          <h2 className="saas-page-title">Digital Menu &amp; QR Ordering</h2>
          <p className="text-sm text-muted">Manage customer QR menu visibility, table QR stickers, and waiter-approved ordering rules.</p>
        </div>
        <div style={{ display: 'flex', gap: '8px', flexWrap: 'wrap' }}>
          {onOpenProductsTab && (
            <Button variant="outline" onClick={onOpenProductsTab}>
              Add / Edit POS Products
            </Button>
          )}
          {qrTables[0] && (
            <Button
              variant="outline"
              onClick={() => window.open(`${originUrl}/menu/${qrTables[0].qrToken}`, '_blank', 'noopener')}
            >
              <Eye className="ui-icon" aria-hidden="true" />
              Preview Customer Menu
            </Button>
          )}
        </div>
      </div>

      {/* Sub-navigation Tabs */}
      <div style={{ display: 'flex', gap: '8px', marginBottom: '16px', flexWrap: 'wrap' }}>
        {[
          { id: 'menu', label: 'Menu Management', Icon: UtensilsCrossed },
          { id: 'categories', label: 'Categories', Icon: FolderTree },
          { id: 'qr', label: 'Table QR Codes', Icon: QrCode },
          { id: 'settings', label: 'Settings', Icon: SettingsIcon }
        ].map(({ id, label, Icon }) => (
          <Button
            key={id}
            variant={subTab === id ? 'primary' : 'outline'}
            onClick={() => setSubTab(id)}
          >
            <Icon className="ui-icon" aria-hidden="true" />
            {label}
          </Button>
        ))}
      </div>

      {error && <div style={{ marginBottom: '12px' }}><Alert type="error" message={error} /></div>}
      {notice && <div style={{ marginBottom: '12px' }} onClick={() => setNotice(null)}><Alert type="success" message={notice} /></div>}

      {loading ? (
        <div style={{ padding: '32px', textAlign: 'center', color: 'var(--color-text-muted)' }}>Loading Digital Menu...</div>
      ) : subTab === 'menu' ? (
        <div className="saas-card" style={{ padding: '16px' }}>
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '12px', gap: '12px', flexWrap: 'wrap' }}>
            <input
              type="text"
              className="form-control"
              placeholder="Search products or categories..."
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              style={{ maxWidth: '320px' }}
            />
            <span className="text-sm text-muted">{filteredProducts.length} items</span>
          </div>
          <div style={{ overflowX: 'auto' }}>
            <table className="data-table" style={{ width: '100%' }}>
              <thead>
                <tr>
                  <th>Product</th>
                  <th>Category</th>
                  <th>Price</th>
                  <th>Dietary</th>
                  <th>Order</th>
                  <th>Digital Menu</th>
                  <th>Stock Status</th>
                </tr>
              </thead>
              <tbody>
                {filteredProducts.map((p) => (
                  <tr key={p.id}>
                    <td>
                      <div style={{ display: 'flex', alignItems: 'center', gap: '10px' }}>
                        {p.imageUrl && (
                          <img src={p.imageUrl} alt={p.name} style={{ width: '36px', height: '36px', borderRadius: '6px', objectFit: 'cover' }} />
                        )}
                        <div>
                          <strong>{p.name}</strong>
                          <div className="text-xs text-muted">{p.description ? p.description.slice(0, 48) : 'No description'}</div>
                        </div>
                      </div>
                    </td>
                    <td>{p.categoryName}</td>
                    <td>₹{p.basePrice}</td>
                    <td>
                      <select
                        className="form-control"
                        value={p.dietaryType || 'NONE'}
                        disabled={savingId === p.id}
                        onChange={(e) => handleUpdateProduct(p.id, { dietaryType: e.target.value })}
                        style={{ minWidth: '105px', padding: '4px 8px' }}
                      >
                        <option value="NONE">Unspecified</option>
                        <option value="VEG">Veg</option>
                        <option value="NON_VEG">Non-Veg</option>
                        <option value="EGG">Egg</option>
                        <option value="VEGAN">Vegan</option>
                      </select>
                    </td>
                    <td>
                      <input
                        type="number"
                        className="form-control"
                        defaultValue={p.digitalMenuDisplayOrder}
                        onBlur={(e) => {
                          const val = parseInt(e.target.value, 10) || 0;
                          if (val !== p.digitalMenuDisplayOrder) {
                            handleUpdateProduct(p.id, { digitalMenuDisplayOrder: val });
                          }
                        }}
                        style={{ width: '70px', padding: '4px 8px' }}
                      />
                    </td>
                    <td>
                      <Button
                        size="sm"
                        variant={p.showOnDigitalMenu ? 'primary' : 'outline'}
                        disabled={savingId === p.id}
                        onClick={() => handleUpdateProduct(p.id, { showOnDigitalMenu: !p.showOnDigitalMenu })}
                      >
                        {p.showOnDigitalMenu ? 'Published' : 'Hidden'}
                      </Button>
                    </td>
                    <td>
                      <Button
                        size="sm"
                        variant={p.digitalMenuAvailable ? 'outline' : 'danger'}
                        disabled={savingId === p.id}
                        onClick={() => handleUpdateProduct(p.id, { digitalMenuAvailable: !p.digitalMenuAvailable })}
                      >
                        {p.digitalMenuAvailable ? 'Available' : 'Sold Out'}
                      </Button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      ) : subTab === 'categories' ? (
        <div className="saas-card" style={{ padding: '16px' }}>
          <table className="data-table" style={{ width: '100%' }}>
            <thead>
              <tr>
                <th>Category</th>
                <th>Brand</th>
                <th>Display Order</th>
                <th>Digital Menu Visibility</th>
              </tr>
            </thead>
            <tbody>
              {catalog.categories.map((c) => (
                <tr key={c.id}>
                  <td><strong>{c.name}</strong></td>
                  <td>{c.brandName}</td>
                  <td>
                    <input
                      type="number"
                      className="form-control"
                      defaultValue={c.displayOrder}
                      onBlur={(e) => {
                        const val = parseInt(e.target.value, 10) || 0;
                        if (val !== c.displayOrder) {
                          handleUpdateCategory(c.id, { displayOrder: val });
                        }
                      }}
                      style={{ width: '80px', padding: '4px 8px' }}
                    />
                  </td>
                  <td>
                    <Button
                      size="sm"
                      variant={c.showOnDigitalMenu ? 'primary' : 'outline'}
                      disabled={savingId === c.id}
                      onClick={() => handleUpdateCategory(c.id, { showOnDigitalMenu: !c.showOnDigitalMenu })}
                    >
                      {c.showOnDigitalMenu ? 'Visible' : 'Hidden'}
                    </Button>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      ) : subTab === 'qr' ? (
        <div>
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '14px', flexWrap: 'wrap', gap: '10px' }}>
            <span className="text-sm text-muted">{qrTables.length} active physical tables · QR tokens stay valid across menu &amp; subtable edits</span>
            <Button variant="primary" onClick={downloadAllQrPdf}>
              <FileDown className="ui-icon" aria-hidden="true" />
              Download All Table QR Cards (PDF)
            </Button>
          </div>
          <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fill, minmax(260px, 1fr))', gap: '16px' }}>
            {qrTables.map((t) => (
              <div key={t.id} className="saas-card" style={{ padding: '16px', display: 'flex', flexDirection: 'column', alignItems: 'center', gap: '10px' }}>
                <div style={{ display: 'flex', justifyContent: 'space-between', width: '100%', alignItems: 'center' }}>
                  <strong style={{ fontSize: '1.05rem' }}>Table {t.tableNumber}</strong>
                  <span style={{ fontSize: '0.75rem', fontWeight: 700, padding: '2px 8px', borderRadius: '999px', background: t.qrEnabled ? '#DCFCE7' : '#FEE2E2', color: t.qrEnabled ? '#166534' : '#991B1B' }}>
                    {t.qrEnabled ? 'Active' : 'Disabled'}
                  </span>
                </div>
                {qrDataUrls[t.id] && (
                  <img src={qrDataUrls[t.id]} alt={`QR Table ${t.tableNumber}`} style={{ width: '160px', height: '160px', borderRadius: '8px', border: '1px solid var(--color-border)' }} />
                )}
                <div className="text-xs text-muted" style={{ wordBreak: 'break-all', textAlign: 'center' }}>
                  /menu/{t.qrToken.slice(0, 14)}...
                </div>
                <div style={{ display: 'flex', gap: '6px', flexWrap: 'wrap', justifyContent: 'center' }}>
                  <Button size="sm" variant="outline" onClick={() => setPreviewQrTable(t)}>
                    <Eye className="ui-icon" aria-hidden="true" /> Card
                  </Button>
                  <Button size="sm" variant="outline" onClick={() => downloadQrPng(t)}>
                    <Download className="ui-icon" aria-hidden="true" /> PNG
                  </Button>
                  <Button size="sm" variant="outline" onClick={() => downloadQrSvg(t)}>
                    SVG
                  </Button>
                </div>
                <div style={{ display: 'flex', gap: '6px', width: '100%', justifyContent: 'center', marginTop: '4px' }}>
                  <Button size="sm" variant={t.qrEnabled ? 'outline' : 'primary'} disabled={savingId === t.id} onClick={() => handleToggleQr(t)}>
                    {t.qrEnabled ? 'Disable' : 'Enable'}
                  </Button>
                  <Button size="sm" variant="ghost" disabled={savingId === t.id} onClick={() => handleRegenerateQr(t)}>
                    <RefreshCw className="ui-icon" aria-hidden="true" /> Regenerate
                  </Button>
                </div>
              </div>
            ))}
          </div>
        </div>
      ) : (
        <form onSubmit={handleSaveSettings} className="saas-card" style={{ padding: '20px', maxWidth: '580px', display: 'flex', flexDirection: 'column', gap: '14px' }}>
          <label style={{ display: 'flex', alignItems: 'center', gap: '10px', fontWeight: 600 }}>
            <input
              type="checkbox"
              checked={settings.digitalOrderingEnabled}
              onChange={(e) => setSettings((s) => ({ ...s, digitalOrderingEnabled: e.target.checked }))}
            />
            Enable Digital Menu Ordering (requires Waiter Approval before KOT)
          </label>
          <label style={{ display: 'flex', alignItems: 'center', gap: '10px', fontWeight: 600 }}>
            <input
              type="checkbox"
              checked={settings.browseOnlyMode}
              onChange={(e) => setSettings((s) => ({ ...s, browseOnlyMode: e.target.checked }))}
            />
            Browse-Only Mode (customers can view menu without placing orders)
          </label>
          <div className="form-group" style={{ marginBottom: 0 }}>
            <label className="form-label">Café Brand Name</label>
            <input
              type="text"
              className="form-control"
              value={settings.brandName || ''}
              onChange={(e) => setSettings((s) => ({ ...s, brandName: e.target.value }))}
            />
          </div>
          <div className="form-group" style={{ marginBottom: 0 }}>
            <label className="form-label">Logo URL (optional)</label>
            <input
              type="text"
              className="form-control"
              value={settings.logoUrl || ''}
              onChange={(e) => setSettings((s) => ({ ...s, logoUrl: e.target.value }))}
            />
          </div>
          <div className="form-group" style={{ marginBottom: 0 }}>
            <label className="form-label">Customer Ordering Instructions</label>
            <textarea
              className="form-control"
              rows={3}
              value={settings.orderingInstructions || ''}
              onChange={(e) => setSettings((s) => ({ ...s, orderingInstructions: e.target.value }))}
            />
          </div>
          <div className="form-group" style={{ marginBottom: 0 }}>
            <label className="form-label">Pending Request Expiration (minutes, 5–240)</label>
            <input
              type="number"
              min={5}
              max={240}
              className="form-control"
              value={settings.pendingRequestExpiryMinutes}
              onChange={(e) => setSettings((s) => ({ ...s, pendingRequestExpiryMinutes: Number(e.target.value) }))}
              style={{ maxWidth: '140px' }}
            />
          </div>
          <hr style={{ border: 'none', borderTop: '1px solid var(--color-border)', margin: '6px 0' }} />
          <label style={{ display: 'flex', alignItems: 'center', gap: '10px', fontWeight: 600 }}>
            <input
              type="checkbox"
              checked={settings.callWaiterEnabled !== false}
              onChange={(e) => setSettings((s) => ({ ...s, callWaiterEnabled: e.target.checked }))}
            />
            Enable &quot;Call Waiter&quot; Service Requests (works even when ordering is disabled)
          </label>
          <div className="form-group" style={{ marginBottom: 0 }}>
            <label className="form-label">Call Waiter Confirmation Message</label>
            <input
              type="text"
              className="form-control"
              value={settings.callWaiterMessage || ''}
              placeholder="Your waiter has been notified. Please wait, someone will assist you shortly."
              onChange={(e) => setSettings((s) => ({ ...s, callWaiterMessage: e.target.value }))}
            />
          </div>
          <div className="form-group" style={{ marginBottom: 0 }}>
            <label className="form-label">Call Waiter Cooldown (seconds, 15–600)</label>
            <input
              type="number"
              min={15}
              max={600}
              className="form-control"
              value={settings.callWaiterCooldownSeconds || 60}
              onChange={(e) => setSettings((s) => ({ ...s, callWaiterCooldownSeconds: Number(e.target.value) }))}
              style={{ maxWidth: '140px' }}
            />
          </div>
          <div>
            <Button type="submit" variant="primary" loading={savingSettings}>
              Save Settings
            </Button>
          </div>
        </form>
      )}

      {/* Printable QR Card Preview Modal */}
      {previewQrTable && (
        <Modal
          isOpen={Boolean(previewQrTable)}
          onClose={() => setPreviewQrTable(null)}
          title={`Printable QR Card — Table ${previewQrTable.tableNumber}`}
          maxWidth="380px"
          footer={
            <>
              <Button variant="outline" onClick={() => setPreviewQrTable(null)}>Close</Button>
              <Button variant="primary" onClick={() => downloadQrPng(previewQrTable)}>
                <Download className="ui-icon" aria-hidden="true" /> Download PNG
              </Button>
            </>
          }
        >
          <div style={{ textAlign: 'center', padding: '16px', border: '2px solid #0A3D29', borderRadius: '14px', background: '#FFFFFF' }}>
            {settings.logoUrl && (
              <img src={settings.logoUrl} alt="Cafe Logo" style={{ width: '48px', height: '48px', objectFit: 'contain', marginBottom: '6px' }} />
            )}
            <div style={{ fontWeight: 800, color: '#0A3D29', fontSize: '1.05rem' }}>{settings.brandName}</div>
            <div style={{ fontWeight: 800, fontSize: '1.5rem', margin: '6px 0 10px', color: '#0F172A' }}>
              TABLE {previewQrTable.tableNumber}
            </div>
            {qrDataUrls[previewQrTable.id] && (
              <img src={qrDataUrls[previewQrTable.id]} alt="QR" style={{ width: '210px', height: '210px' }} />
            )}
            <div style={{ fontWeight: 700, marginTop: '10px', color: '#0A3D29' }}>
              Scan to View Menu &amp; Order
            </div>
          </div>
        </Modal>
      )}
    </div>
  );
}

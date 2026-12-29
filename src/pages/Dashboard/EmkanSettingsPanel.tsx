import React, { useEffect, useState } from "react";
import { Clock, Loader } from "lucide-react";
import {
  emkanErrorMessage,
  getEmkanSettings,
  saveEmkanSettings,
  type EmkanSettingsInput,
} from "../../services/emkan";

const EMPTY: EmkanSettingsInput = {
  enabled: false,
  environment: "uat",
  merchantId: "",
  username: "",
  password: "",
};

const EmkanSettingsPanel: React.FC = () => {
  const [form, setForm] = useState<EmkanSettingsInput>(EMPTY);
  const [hasPassword, setHasPassword] = useState(false);
  const [busy, setBusy] = useState(true);
  const [result, setResult] = useState<{ ok: boolean; text: string } | null>(
    null,
  );

  useEffect(() => {
    getEmkanSettings()
      .then(({ hasPassword, ...saved }) => {
        setForm({ ...saved, password: "" });
        setHasPassword(hasPassword);
      })
      .catch((error) => {
        console.error("Error loading Emkan settings:", error);
        setResult({ ok: false, text: emkanErrorMessage(error) });
      })
      .finally(() => setBusy(false));
  }, []);

  const set = (patch: Partial<EmkanSettingsInput>) =>
    setForm((prev) => ({ ...prev, ...patch }));

  const save = async () => {
    setBusy(true);
    setResult(null);
    try {
      const { verified, message } = await saveEmkanSettings(form);
      setHasPassword(true);
      set({ password: "", enabled: form.enabled && verified });
      setResult({ ok: verified, text: message });
    } catch (error) {
      console.error("Emkan save error:", error);
      setResult({ ok: false, text: emkanErrorMessage(error) });
    } finally {
      setBusy(false);
    }
  };

  const field = (
    key: "merchantId" | "username",
    label: string,
  ) => (
    <div className="form-group">
      <label htmlFor={`emkan-${key}`}>{label}</label>
      <input
        id={`emkan-${key}`}
        type="text"
        dir="ltr"
        autoComplete="off"
        value={form[key]}
        onChange={(e) => set({ [key]: e.target.value })}
      />
    </div>
  );

  return (
    <div className="tabby-settings emkan-settings">
      <h3>
        <Clock size={18} />
        بوابة إمكان
      </h3>
      <p className="settings-description">
        عند التفعيل يدفع العميل مباشرة عبر إمكان. بدون تفعيل تبقى الطريقة
        اليدوية: يصلك إيميل وترسل رابط الدفع للعميل عبر واتساب.
      </p>
      <div className="form-group">
        <label htmlFor="emkan-environment">البيئة</label>
        <select
          id="emkan-environment"
          value={form.environment}
          onChange={(e) =>
            set({
              environment: e.target.value as EmkanSettingsInput["environment"],
            })
          }
        >
          <option value="uat">تجريبية (UAT)</option>
          <option value="production">إنتاج (مدفوعات حقيقية)</option>
        </select>
      </div>
      {field("merchantId", "رقم التاجر (Merchant ID)")}
      <div className="form-row">
        {field("username", "مفتاح الـ API (API Key)")}
        <div className="form-group">
          <label htmlFor="emkan-password">سرّ الـ API (API Secret)</label>
          <input
            id="emkan-password"
            type="password"
            dir="ltr"
            autoComplete="new-password"
            value={form.password}
            placeholder={hasPassword ? "محفوظ — اتركه فارغاً للإبقاء عليه" : ""}
            onChange={(e) => set({ password: e.target.value })}
          />
        </div>
      </div>
      <label className="checkbox-label">
        <input
          type="checkbox"
          checked={form.enabled}
          onChange={(e) => set({ enabled: e.target.checked })}
        />
        <span>تفعيل بوابة إمكان للعملاء</span>
      </label>
      <div className="tabby-actions">
        <button
          type="button"
          className="btn btn-primary"
          onClick={save}
          disabled={busy}
        >
          {busy ? <Loader className="spinner" size={16} /> : "حفظ واختبار الاتصال"}
        </button>
      </div>
      {result && (
        <p
          role="status"
          className={result.ok ? "success-text" : "emkan-error-text"}
        >
          {result.text}
        </p>
      )}
    </div>
  );
};

export default EmkanSettingsPanel;

import React, { useEffect, useState } from "react";
import { Clock, Loader } from "lucide-react";
import {
  getTabbySettings,
  saveTabbySettings,
  tabbyErrorMessage,
  type TabbySettingsInput,
} from "../../services/tabby";

const EMPTY: TabbySettingsInput = {
  enabled: false,
  publicKey: "",
  secretKey: "",
  merchantCode: "",
};

const TabbySettingsPanel: React.FC = () => {
  const [form, setForm] = useState<TabbySettingsInput>(EMPTY);
  const [hasSecretKey, setHasSecretKey] = useState(false);
  const [busy, setBusy] = useState(true);
  const [result, setResult] = useState<{ ok: boolean; text: string } | null>(
    null,
  );

  useEffect(() => {
    getTabbySettings()
      .then(({ hasSecretKey, ...saved }) => {
        setForm({ ...saved, secretKey: "" });
        setHasSecretKey(hasSecretKey);
      })
      .catch((error) => {
        console.error("Error loading Tabby settings:", error);
        setResult({ ok: false, text: tabbyErrorMessage(error) });
      })
      .finally(() => setBusy(false));
  }, []);

  const set = (patch: Partial<TabbySettingsInput>) =>
    setForm((prev) => ({ ...prev, ...patch }));

  const save = async () => {
    setBusy(true);
    setResult(null);
    try {
      const { enabled, isTest } = await saveTabbySettings(form);
      if (enabled) {
        setHasSecretKey(true);
        set({ secretKey: "" });
      }
      setResult({
        ok: true,
        text: !enabled
          ? "تم إيقاف تابي"
          : isTest
            ? "تابي مفعّلة بمفاتيح الاختبار، والـ webhook مسجّل"
            : "تابي مفعّلة بالمفاتيح الحية، والـ webhook مسجّل",
      });
    } catch (error) {
      console.error("Tabby save error:", error);
      setResult({ ok: false, text: tabbyErrorMessage(error) });
    } finally {
      setBusy(false);
    }
  };

  const field = (
    key: "publicKey" | "secretKey" | "merchantCode",
    label: string,
    placeholder = "",
  ) => (
    <div className="form-group">
      <label htmlFor={`tabby-${key}`}>{label}</label>
      <input
        id={`tabby-${key}`}
        type={key === "secretKey" ? "password" : "text"}
        dir="ltr"
        autoComplete={key === "secretKey" ? "new-password" : "off"}
        value={form[key]}
        placeholder={placeholder}
        onChange={(e) => set({ [key]: e.target.value })}
      />
    </div>
  );

  return (
    <div className="tabby-settings emkan-settings">
      <h3>
        <Clock size={18} />
        إعدادات تابي
      </h3>
      <p className="settings-description">
        الحفظ يتحقق من المفاتيح لدى تابي ويسجّل الـ webhook. عند الانتقال من
        الاختبار إلى الإنتاج أدخل المفتاحين الحيين معاً ثم احفظ من جديد.
      </p>
      {field("publicKey", "المفتاح العام (Public Key)", "pk_...")}
      {field(
        "secretKey",
        "المفتاح السري (Secret Key)",
        hasSecretKey ? "محفوظ — اتركه فارغاً للإبقاء عليه" : "",
      )}
      {field("merchantCode", "رمز التاجر (Merchant Code)")}
      <label className="checkbox-label">
        <input
          type="checkbox"
          checked={form.enabled}
          onChange={(e) => set({ enabled: e.target.checked })}
        />
        <span>تفعيل تابي للعملاء</span>
      </label>
      <div className="tabby-actions">
        <button
          type="button"
          className="btn btn-primary"
          onClick={save}
          disabled={busy}
        >
          {busy ? <Loader className="spinner" size={16} /> : "حفظ"}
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

export default TabbySettingsPanel;

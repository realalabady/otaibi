import React, { useEffect, useRef, useState } from "react";
import { useStore } from "../../store/useStore";
import "./TabbySnippet.css";

type SnippetConstructor = new (options: Record<string, string>) => unknown;

declare global {
  interface Window {
    TabbyPromo?: SnippetConstructor;
    TabbyCard?: SnippetConstructor;
  }
}

const SCRIPTS = {
  promo: "https://checkout.tabby.ai/tabby-promo.js",
  card: "https://checkout.tabby.ai/tabby-card.js",
} as const;

const loading = new Map<string, Promise<void>>();

function loadScript(src: string): Promise<void> {
  const existing = loading.get(src);
  if (existing) return existing;
  const promise = new Promise<void>((resolve, reject) => {
    const script = document.createElement("script");
    script.src = src;
    script.async = true;
    script.onload = () => resolve();
    script.onerror = () => {
      loading.delete(src); // محاولة جديدة عند العرض التالي
      script.remove();
      reject(new Error(`Failed to load ${src}`));
    };
    document.head.appendChild(script);
  });
  loading.set(src, promise);
  return promise;
}

let nextId = 0;

type Props = { price: number } & (
  | { kind: "promo"; source: "product" | "cart" }
  | { kind: "card"; source?: undefined }
);

/** سكربتات تابي الرسمية: promo لصفحتي المنتج والسلة، وcard لصفحة الدفع. */
const TabbySnippet: React.FC<Props> = ({ kind, price, source }) => {
  const publicKey = useStore((s) => s.tabbyPublic?.publicKey);
  const merchantCode = useStore((s) => s.tabbyPublic?.merchantCode);
  const hostRef = useRef<HTMLDivElement>(null);
  const [failed, setFailed] = useState(false);
  const amount = price.toFixed(2);

  useEffect(() => {
    const host = hostRef.current;
    if (!host || !publicKey || !merchantCode) return;
    let active = true;
    // السكربت لا يعيد الرسم داخل الحاوية نفسها، فكل سعر يحصل على حاوية جديدة.
    // لا تجعل الـ id مساوياً لـ TabbyPromo/TabbyCard: يحجب المُنشئ بصمت.
    const box = document.createElement("div");
    box.id = `tabby-box-${++nextId}`;
    host.appendChild(box);
    loadScript(SCRIPTS[kind])
      .then(() => {
        if (!active) return;
        const Snippet = kind === "promo" ? window.TabbyPromo : window.TabbyCard;
        if (!Snippet) throw new Error(`Tabby ${kind} constructor missing`);
        new Snippet({
          selector: `#${box.id}`,
          currency: "SAR",
          price: amount,
          lang: "ar",
          publicKey,
          merchantCode,
          ...(source ? { source } : {}),
        });
        setFailed(false);
      })
      .catch((error) => {
        console.error("Tabby snippet error:", error);
        if (active) setFailed(true);
      });
    return () => {
      active = false;
      box.remove();
    };
  }, [kind, source, amount, publicKey, merchantCode]);

  if (!publicKey || !merchantCode) return null;

  const learnMore = `https://checkout.tabby.sa/promos/product-page/installments/ar/?${new URLSearchParams(
    { price: amount, currency: "SAR", merchant_code: merchantCode, public_key: publicKey },
  )}`;

  return (
    <div className="tabby-snippet">
      <div ref={hostRef} />
      {/* النص البديل المعتمد من تابي، والقسط يشمل رسوم الخدمة 1.5% في السعودية */}
      {failed && kind === "card" && (
        <p className="tabby-snippet-fallback">
          4 دفعات بقيمة {((price * 1.015) / 4).toFixed(2)} شهريًا أو حتى 12 شهرًا.{" "}
          <a href={learnMore} target="_blank" rel="noreferrer">
            اعرف المزيد
          </a>
        </p>
      )}
    </div>
  );
};

export default TabbySnippet;

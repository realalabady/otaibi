import { useEffect, useState } from "react";
import { cartKey, checkTabbyAvailability, saveTabbyCart } from "../../services/tabby";
import { useStore } from "../../store/useStore";

/**
 * الفحص المسبق عند خطوة الدفع، ويُعاد كلما تغيّر الجوال أو السلة أو الإجمالي.
 * يعيد true فقط عندما ترفض تابي صراحةً؛ أي خطأ أو مهلة يبقي الطريقة ظاهرة.
 */
export function useTabbyPrescore(active: boolean, phone: string, total: number): boolean {
  const cart = useStore((s) => s.cart);
  const [rejected, setRejected] = useState<Record<string, boolean>>({});
  const key = `${phone}|${total}|${cartKey(cart)}`;
  const known = key in rejected;

  useEffect(() => {
    if (!active || known) return;
    let current = true;
    saveTabbyCart(cart)
      .then(() => checkTabbyAvailability(phone))
      .then(({ available }) => {
        if (current) setRejected((prev) => ({ ...prev, [key]: !available }));
      })
      .catch((error) => console.error("Tabby pre-scoring error:", error));
    return () => {
      current = false;
    };
  }, [active, known, key, phone, cart]);

  return active && rejected[key] === true;
}

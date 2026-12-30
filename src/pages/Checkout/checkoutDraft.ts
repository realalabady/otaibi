/** بيانات النموذج أثناء الانتقال إلى صفحة تابي، حتى لا يعيد العميل كتابتها عند العودة. */
export interface CheckoutForm {
  fullName: string;
  phone: string;
  city: string;
  district: string;
  street: string;
  building: string;
  nationalAddress: string;
  notes: string;
  paymentMethod: string;
}

const draftKey = (userId: string) => `checkout-draft:${userId}`;

export function saveDraft(userId: string, form: CheckoutForm) {
  try {
    sessionStorage.setItem(draftKey(userId), JSON.stringify(form));
  } catch (error) {
    console.error("Error saving checkout draft:", error);
  }
}

export function loadDraft(userId: string | undefined): CheckoutForm | null {
  if (!userId) return null;
  try {
    return JSON.parse(sessionStorage.getItem(draftKey(userId)) ?? "null");
  } catch {
    return null;
  }
}

export function clearDraft(userId: string) {
  try {
    sessionStorage.removeItem(draftKey(userId));
  } catch {
    // التخزين غير متاح: لا توجد مسودة أصلاً
  }
}

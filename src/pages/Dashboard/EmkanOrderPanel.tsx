import React, { useState } from "react";
import type { FirestoreOrder } from "../../services/firestore";
import {
  cancelEmkanPayment,
  emkanErrorMessage,
  getEmkanPayment,
  getEmkanRefundDetails,
  refundEmkanPayment,
} from "../../services/emkan";

/** إدارة دفعة إمكان من نافذة الطلب: تحديث الحالة، الإلغاء، الاسترداد. */
const EmkanOrderPanel: React.FC<{ order: FirestoreOrder }> = ({ order }) => {
  const [busy, setBusy] = useState(false);
  const paid = order.paymentStatus === "paid";
  const open = (order.paymentStatus ?? "pending") === "pending";

  const run = async (action: () => Promise<string | null>) => {
    setBusy(true);
    try {
      const message = await action();
      if (message) alert(message);
    } catch (error) {
      console.error("Emkan action error:", error);
      alert(emkanErrorMessage(error));
    } finally {
      setBusy(false);
    }
  };

  const refresh = () =>
    run(async () => {
      if (paid) {
        const details = await getEmkanRefundDetails(order.id);
        return `المسترد: ${details.refundedAmount} ر.س — المتبقي: ${details.remainingAmount} ر.س`;
      }
      const { paymentStatus } = await getEmkanPayment(order.id);
      const labels = {
        paid: "مدفوع",
        pending: "لم يكتمل الدفع بعد",
        failed: "لم يتم الدفع",
        refunded: "مسترد",
      };
      return `حالة الدفع لدى إمكان: ${labels[paymentStatus]}`;
    });

  const cancel = () =>
    run(async () => {
      if (!window.confirm("إلغاء عملية الدفع لدى إمكان؟")) return null;
      await cancelEmkanPayment(order.id);
      return "تم إلغاء عملية الدفع";
    });

  const refund = () =>
    run(async () => {
      const { remainingAmount } = await getEmkanRefundDetails(order.id);
      if (remainingAmount <= 0) return "تم استرداد كامل المبلغ مسبقاً";
      const input = window.prompt(
        `مبلغ الاسترداد (المتاح ${remainingAmount} ر.س):`,
        String(remainingAmount),
      );
      if (input === null) return null;
      const amount = Number(input);
      if (!(amount > 0) || amount > remainingAmount) return "مبلغ غير صحيح";
      if (!window.confirm(`تأكيد استرداد ${amount} ر.س للعميل عبر إمكان؟`)) {
        return null;
      }
      const details = await refundEmkanPayment(order.id, amount);
      return `أُرسل طلب الاسترداد. المتبقي: ${details.remainingAmount} ر.س`;
    });

  return (
    <div className="detail-section">
      <h4>دفعة إمكان</h4>
      {order.emkanOrderCode && (
        <div className="detail-row">
          <span>رقم العملية:</span>
          <strong style={{ fontSize: "12px", fontFamily: "monospace" }}>
            {order.emkanOrderCode}
          </strong>
        </div>
      )}
      {order.emkanStatus && (
        <div className="detail-row">
          <span>حالة إمكان:</span>
          <strong>{order.emkanStatus}</strong>
        </div>
      )}
      {!!order.refundedAmount && (
        <div className="detail-row">
          <span>المبلغ المسترد:</span>
          <strong>{order.refundedAmount} ر.س</strong>
        </div>
      )}
      {order.emkanDuplicateOrderCode && (
        <p role="alert" style={{ color: "#ef4444" }}>
          دفع العميل هذا الطلب مرتين. استرد العملية{" "}
          {order.emkanDuplicateOrderCode} من بوابة تجار إمكان.
        </p>
      )}
      <div style={{ display: "flex", gap: "8px", flexWrap: "wrap", marginTop: "12px" }}>
        <button className="btn btn-outline" onClick={refresh} disabled={busy}>
          تحديث الحالة
        </button>
        {open && order.emkanOrderCode && (
          <button className="btn btn-outline" onClick={cancel} disabled={busy}>
            إلغاء الدفع
          </button>
        )}
        {paid && (
          <button className="btn btn-outline" onClick={refund} disabled={busy}>
            استرداد مبلغ
          </button>
        )}
      </div>
    </div>
  );
};

export default EmkanOrderPanel;

import React, { useEffect, useState } from "react";
import { useParams, Link, useNavigate, useSearchParams } from "react-router-dom";
import {
  AlertCircle,
  CheckCircle,
  Clock,
  Loader,
  ShoppingBag,
  Package,
} from "lucide-react";
import { getDoc } from "firebase/firestore";
import { storeDoc } from "../../config/store";
import { useStore } from "../../store/useStore";
import {
  createEmkanCheckout,
  emkanErrorMessage,
  getEmkanPayment,
  type EmkanPayment,
} from "../../services/emkan";
import "./OrderConfirmation.css";

interface ConfirmationOrder {
  id: string;
  total?: number;
  paymentStatus?: string;
  status?: string;
  customer?: string;
  paymentMethod?: string;
  emkanGateway?: boolean;
}

const POLL_INTERVAL_MS = 5000;
const MAX_POLLS = 24;

const OrderConfirmation: React.FC = () => {
  const { orderId } = useParams<{ orderId: string }>();
  const navigate = useNavigate();
  const { storeInfo } = useStore();
  const [order, setOrder] = useState<ConfirmationOrder | null>(null);
  const [loading, setLoading] = useState(true);
  const [searchParams] = useSearchParams();
  const returnedPaid = searchParams.get("emkan") === "success";
  const [payment, setPayment] = useState<EmkanPayment | null>(null);
  const [polling, setPolling] = useState(false);
  const [paying, setPaying] = useState(false);
  const [payError, setPayError] = useState("");

  useEffect(() => {
    let active = true;
    const load = async () => {
      if (!orderId) {
        setLoading(false);
        return;
      }
      try {
        const snap = await getDoc(storeDoc("orders", orderId));
        if (active && snap.exists()) {
          setOrder({ id: snap.id, ...snap.data() } as ConfirmationOrder);
        }
      } catch (err) {
        console.error("Error loading order confirmation:", err);
      } finally {
        if (active) setLoading(false);
      }
    };
    load();
    return () => {
      active = false;
    };
  }, [orderId]);

  // حالة الدفع تأتي من الخادم دائماً؛ رابط العودة وحده لا يثبت الدفع.
  const isEmkan = order?.paymentMethod === "emkan";
  useEffect(() => {
    if (!orderId || !isEmkan) return;
    let active = true;
    let timer: ReturnType<typeof setTimeout>;
    const check = async (remaining: number) => {
      let again = true;
      try {
        const result = await getEmkanPayment(orderId);
        if (!active) return;
        setPayment(result);
        again = result.paymentStatus === "pending";
      } catch (err) {
        console.error("Error checking Emkan payment:", err);
        if (!active) return;
      }
      if (again && remaining > 0) {
        timer = setTimeout(() => check(remaining - 1), POLL_INTERVAL_MS);
      } else {
        setPolling(false);
      }
    };
    setPolling(returnedPaid);
    check(returnedPaid ? MAX_POLLS : 0);
    return () => {
      active = false;
      clearTimeout(timer);
    };
  }, [orderId, isEmkan, returnedPaid]);

  const handlePay = async () => {
    if (!orderId) return;
    setPaying(true);
    setPayError("");
    try {
      const checkout = await createEmkanCheckout(orderId);
      if (checkout.status === "redirect") {
        window.location.assign(checkout.paymentUrl);
        return; // يبقى الزر معطلاً حتى تنتقل الصفحة
      }
      setPayment({ gateway: true, paymentStatus: "paid" });
    } catch (err) {
      console.error("Error starting Emkan checkout:", err);
      setPayError(emkanErrorMessage(err));
    }
    setPaying(false);
  };

  const paymentStatus = payment?.paymentStatus ?? order?.paymentStatus;
  const gateway = payment?.gateway ?? order?.emkanGateway ?? false;
  const awaitingEmkan =
    gateway &&
    order?.status !== "cancelled" &&
    (paymentStatus === "pending" || paymentStatus === "failed");
  const emkanFailed = awaitingEmkan && paymentStatus === "failed";

  const formatPrice = (price: number) =>
    new Intl.NumberFormat("ar-SA", {
      style: "currency",
      currency: storeInfo.currency || "SAR",
    }).format(price);

  const orderNumber = orderId ? orderId.slice(-8).toUpperCase() : "";

  return (
    <div className="order-confirmation-page">
      <div className="container">
        <div className="confirmation-card">
          {loading ? (
            <div className="confirmation-loading">
              <Loader className="spinner" size={40} aria-hidden="true" />
              <p>جاري تحميل تفاصيل الطلب…</p>
            </div>
          ) : (
            <>
              <div
                className={`confirmation-icon ${emkanFailed ? "failed" : awaitingEmkan ? "waiting" : ""}`}
                aria-hidden="true"
              >
                {emkanFailed ? (
                  <AlertCircle size={72} />
                ) : awaitingEmkan ? (
                  <Clock size={72} />
                ) : (
                  <CheckCircle size={72} />
                )}
              </div>
              <h1>
                {emkanFailed
                  ? "لم يكتمل الدفع"
                  : awaitingEmkan
                    ? "طلبك بانتظار الدفع"
                    : "تم استلام طلبك بنجاح!"}
              </h1>
              <p className="confirmation-subtitle">
                {awaitingEmkan
                  ? "طلبك محفوظ، ويبدأ تجهيزه بعد اكتمال الدفع عبر إمكان."
                  : `شكراً لك على الشراء من ${storeInfo.storeName || "متجرنا"}`}
              </p>

              <div className="confirmation-order-box">
                <span className="label">رقم الطلب</span>
                <span className="order-number">#{orderNumber}</span>
              </div>

              {order?.total != null && (
                <div className="confirmation-total">
                  <Package size={18} aria-hidden="true" />
                  <span>الإجمالي: </span>
                  <strong>{formatPrice(order.total)}</strong>
                </div>
              )}

              {paymentStatus === "paid" && (
                <div className="confirmation-paid">تم الدفع بنجاح ✓</div>
              )}

              {paymentStatus === "refunded" && (
                <div className="confirmation-pending">
                  تم استرداد مبلغ هذا الطلب.
                </div>
              )}

              {awaitingEmkan && polling && (
                <div className="confirmation-pending" role="status">
                  <Loader className="spinner" size={18} aria-hidden="true" />{" "}
                  جاري تأكيد الدفع مع إمكان…
                </div>
              )}

              {awaitingEmkan && !polling && (
                <div className="confirmation-pay">
                  {payError && <p role="alert">{payError}</p>}
                  <button
                    type="button"
                    className="btn btn-primary"
                    onClick={handlePay}
                    disabled={paying}
                  >
                    {paying
                      ? "جاري التحويل إلى إمكان…"
                      : emkanFailed
                        ? "إعادة محاولة الدفع عبر إمكان"
                        : "إكمال الدفع عبر إمكان"}
                  </button>
                </div>
              )}

              {isEmkan && !gateway && paymentStatus !== "paid" && (
                <div className="confirmation-pending">
                  طلبك قيد الانتظار. سيتواصل معك المتجر عبر واتساب لإرسال رابط
                  الدفع حتى تكمل التقسيط على 5 دفعات عبر إمكان.
                </div>
              )}

              <div className="confirmation-actions">
                <Link to="/account" className="btn btn-primary">
                  عرض طلباتي
                </Link>
                <button
                  type="button"
                  className="btn btn-outline"
                  onClick={() => navigate("/products")}
                >
                  <ShoppingBag size={18} aria-hidden="true" />
                  مواصلة التسوق
                </button>
              </div>
            </>
          )}
        </div>
      </div>
    </div>
  );
};

export default OrderConfirmation;

import React, { useEffect, useState } from "react";
import { Link, useNavigate } from "react-router-dom";
import { Loader } from "lucide-react";
import Header from "../../components/Header/Header";
import Footer from "../../components/Footer/Footer";
import {
  getTabbyPaymentStatus,
  TABBY_CANCELLED,
  TABBY_REJECTED,
} from "../../services/tabby";
import { useStore } from "../../store/useStore";
import { clearDraft } from "./checkoutDraft";
import "./Checkout.css";

const POLLS = 20;
const POLL_DELAY_MS = 3000;

interface Props {
  result: string;
  orderId: string;
  userId: string;
}

/**
 * العودة من صفحة تابي. نتيجة الرابط مجرد تلميح: الخادم وحده يقرر إن كان الطلب مدفوعاً.
 * تُعرض بدل نموذج الدفع، فلا يعمل توجيه السلة الفارغة أثناء معالجتها.
 */
const TabbyReturn: React.FC<Props> = ({ result, orderId, userId }) => {
  const navigate = useNavigate();
  const clearCart = useStore((s) => s.clearCart);
  const [attempt, setAttempt] = useState(0);
  const [timedOut, setTimedOut] = useState(false);

  useEffect(() => {
    let active = true;
    const run = async () => {
      const polls = result === "success" ? POLLS : 1;
      for (let i = 0; i < polls; i++) {
        if (i > 0) await new Promise((r) => setTimeout(r, POLL_DELAY_MS));
        if (!active) return;
        const status = await getTabbyPaymentStatus(orderId);
        if (!active) return;
        if (status === "paid") {
          clearCart();
          clearDraft(userId);
          navigate(`/order-confirmation/${orderId}`, { replace: true });
          return;
        }
        if (status === "failed") break;
        if (result === "success" && i === polls - 1) {
          setTimedOut(true);
          return;
        }
      }
      navigate("/checkout", {
        replace: true,
        state: {
          tabbyMessage:
            result === "cancel" ? TABBY_CANCELLED : TABBY_REJECTED.not_available,
        },
      });
    };
    run();
    return () => {
      active = false;
    };
  }, [result, orderId, userId, attempt, clearCart, navigate]);

  return (
    <>
      <Header />
      <div className="checkout-page">
        <div className="container">
          <div className="tabby-return" role="status">
            {timedOut ? (
              <>
                <h1>ما زلنا نؤكد دفعتك</h1>
                <p>
                  لا تُعد الدفع. سيظهر الطلب في حسابك فور تأكيد الدفعة.
                </p>
                <div className="order-actions">
                  <button
                    type="button"
                    className="btn btn-primary"
                    onClick={() => {
                      setTimedOut(false);
                      setAttempt((n) => n + 1);
                    }}
                  >
                    تحقق مرة أخرى
                  </button>
                  <Link to="/account" className="btn btn-outline">
                    طلباتي
                  </Link>
                </div>
              </>
            ) : (
              <>
                <Loader className="spinner" size={40} />
                <h1>
                  {result === "success"
                    ? "جاري تأكيد الدفع..."
                    : "جاري التحقق من حالة الدفع..."}
                </h1>
                <p>يرجى عدم إغلاق الصفحة.</p>
              </>
            )}
          </div>
        </div>
      </div>
      <Footer />
    </>
  );
};

export default TabbyReturn;

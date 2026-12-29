import React from "react";
import emkanLogo from "../../assets/payments/emkan.svg";
import tabbyLogo from "../../assets/payments/tabby.svg";
import tamaraLogo from "../../assets/payments/tamara.svg";
import "./PayLaterBanner.css";

const MESSAGE = "اشتري الآن وادفع لاحقاً";

const PROVIDERS = [
  { id: "tamara", name: "تمارا", logo: tamaraLogo },
  { id: "emkan", name: "إمكان", logo: emkanLogo },
  { id: "tabby", name: "تابي", logo: tabbyLogo },
] as const;

/** نسختان متطابقتان من المجموعة: عند تحرّك الشريط 50% تبدأ الحلقة من جديد بلا قفزة. */
const GROUPS = 2;
/** تكرار يكفي ليغطي أعرض الشاشات. */
const REPEATS = 5;

const PayLaterBanner: React.FC = () => (
  <section
    className="pay-later"
    aria-label={`${MESSAGE}: ${PROVIDERS.map((p) => p.name).join("، ")}`}
  >
    <div className="pay-later-track" aria-hidden="true">
      {Array.from({ length: GROUPS }, (_, group) => (
        <div className="pay-later-group" key={group}>
          {Array.from({ length: REPEATS }, (_, i) => (
            <div className="pay-later-item" key={i}>
              <span className="pay-later-text">{MESSAGE}</span>
              {PROVIDERS.map(({ id, logo }) => (
                <span className="pay-later-logo" key={id}>
                  <img src={logo} alt="" />
                </span>
              ))}
            </div>
          ))}
        </div>
      ))}
    </div>
  </section>
);

export default PayLaterBanner;

# Meta WhatsApp — תבנית שיתוף תקלה לאיש מקצוע

**מטרה:** לפתוח שיחה עם איש מקצוע מחוץ לחלון 24 שעות, לקבל אישור, ואז לשלוח אוטומטית את תיאור התקלה + תמונה/סרטון.  
**קטגוריה:** `UTILITY`  
**שימוש בקוד:** «שתף בוואטסאפ» → `forwardTicketPackToExternalPhone` → `maintainos_pro_share` → אחרי «אשר קבלה» → `deliverPendingProShare`.

---

## פרטי התבנית להגשה ב־Meta Business Manager

| שדה | ערך |
|-----|-----|
| **Template name** | `maintainos_pro_share` |
| **Category** | Utility |
| **Language** | Hebrew (`he`) |
| **Header** | אין |
| **Footer** | אין |

### Body (העתק ל־Meta)

```text
שלום, צוות האחזקה של Optical Center.
כדי לקבל את תיאור התקלה והתמונה/סרטון — יש לאשר את ההודעה.
לחצו על הכפתור למטה.
```

### Buttons (Quick Reply)

| # | טקסט (עד 25 תווים) |
|---|---------------------|
| 1 | `אשר קבלה` |

| כפתור | התנהגות במערכת |
|-------|----------------|
| `אשר קבלה` | נשלחים סיכום התקלה + מדיה (תמונה/סרטון) שנשמרו כ־`pending_share`. |

### Sample text

אותו גוף כמו Body (אין משתנים).

---

## אחרי אישור Meta

ב־Vercel / `.env`:

```bash
WHATSAPP_PRO_SHARE_TEMPLATE=maintainos_pro_share
WHATSAPP_PRO_SHARE_TEMPLATE_LANG=he
MAINTAINOS_WA_OUTBOUND_MEDIA_LIVE=1
```

בלי אישור Meta — שליחת התבנית נכשלת עם שגיאה ברורה ב־Ops.

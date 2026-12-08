# סנכרון גיליון ארי → MILO

**כיוון:** חד־כיווני. הגיליון של ארי הוא מקור האמת; MILO מייבא/מעדכן תקלות. אין כתיבה חזרה לגיליון.

## מקור הקובץ

ארי מנהל קובץ Excel רב־לשוניות («טבלת מעקב תחזוקה בחנויות») — לרוב **xlsx בדרייב** שנפתח ב־Sheets (לא native Google Sheet).

קישור נוכחי:
https://docs.google.com/spreadsheets/d/1GdjgGosyEI3QNQjQtKjy25Zc6ZsZNqMF/edit

`ARI_FAULTS_DRIVE_FILE_ID=1GdjgGosyEI3QNQjQtKjy25Zc6ZsZNqMF`

שתפו את הקובץ לקריאה עם `GOOGLE_SERVICE_ACCOUNT_EMAIL` (או הגדירו `ARI_FAULTS_XLSX_URL` לקישור הורדה ציבורי).

## Env (Production)

| משתנה | תפקיד |
|--------|--------|
| `ARI_FAULTS_DRIVE_FILE_ID` | מזהה קובץ Drive (xlsx או Google Sheet) — מומלץ |
| `ARI_FAULTS_SPREADSHEET_ID` | כינוי לאותו מזהה (Sheets) |
| `ARI_FAULTS_XLSX_URL` | קישור ישיר לייצוא xlsx (אם הקובץ משותף בקישור) |
| `ARI_FAULTS_LOCAL_PATH` | נתיב מקומי לפיתוח בלבד |
| `ARI_SHEET_SYNC_DRY_RUN=1` | סופר create/close בלי לכתוב ל־DB |
| `CRON_SECRET` | אימות cron |
| `GOOGLE_SERVICE_ACCOUNT_EMAIL` + `GOOGLE_SERVICE_ACCOUNT_PRIVATE_KEY` | הורדה מדרייב |

## Cron

`GET /api/cron/ari-sheet-sync` כל 15 דק׳ (`vercel.json`).

התנהגות:

- שורה פתוחה חדשה → `createTicket` עם `external_ref`
- שורה שסומנה כטופלה בגיליון → `resolved` לתקלה קיימת עם אותו `external_ref`
- בלי מזהה קובץ → `skipped: true` (לא נכשל)

## מיפוי עמודות (כל לשונית סניף)

| עמודה | תוכן |
|--------|------|
| B | תאריך דיווח |
| C | פרט הבקשה |
| D–E | דחיפות / סטטוס |
| F | הערות |
| G | סיום |

רק שורות **מתחת לקו האדום** (או מתאריך 2025-10-01 אם אין קו).

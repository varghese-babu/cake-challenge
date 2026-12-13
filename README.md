# Cake Challenge – order tracker

A small phone-friendly site to track cake challenge orders: see all orders, mark them paid or given, add new ones, and see a dashboard.

- **This repo has code only, with no order data.** Orders are stored in a separate **private** repo (`cake-challenge-data/orders.json`).
- **Logins:** the owner creates usernames and passwords in the **People** tab. `users.json` holds each person's GitHub access key, locked with their password (PBKDF2-SHA256 600k + AES-GCM). It never holds a key in plain text.
  - Helpers get the *helper key* (orders repo only). The owner also has the *owner key* (orders repo + this repo, to save logins).
  - Removing a person, or giving them a new password, logs them out the next time they open the site. To fully cut someone off, replace the helper key in the People tab.
- Every change is one commit in the data repo, so the history shows who changed what and when.
- **Members' page** (`/jsoya/`): view-only, for JSOYA Mambra members. Shows names, cakes, quantities and paid/given status, with filters and a PDF that follows them. No phone numbers, amounts or profit. A GitHub Action in the private data repo copies that summary to the public `cake-challenge-public` repo after every change, using a write-only deploy key.
- **PDF downloads** on both pages (jsPDF and jsPDF-AutoTable, MIT, in `vendor/`). The tracker's PDF also includes phones and payment/delivery status.
- Open `?demo` to try it with sample data. Nothing is saved in demo mode.

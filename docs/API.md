# API reference

Generated from the route files by `node scripts/generate-api-docs.js`. Run it again after you add or change an endpoint.

How to read this: every address starts with your server address, for example `https://movyq.onrender.com`. "Signed in" means the request must carry the login token in an `Authorization: Bearer <token>` header. Employee (staff) tokens can only reach the sales, expense and stock endpoints the owner allows, and are refused everywhere else. "Admin" means a signed-in administrator session from the admin dashboard.

Every error comes back as JSON with an `error` message. Status codes used: 400 bad input, 401 not signed in or wrong password, 403 not allowed, 404 not found, 429 too many attempts.

Total endpoints: 212

## /api/admin

| Method | Address | Who can use it |
|---|---|---|
| GET | `/api/admin/activity` | Admin |
| GET | `/api/admin/config` | Admin |
| PUT | `/api/admin/config` | Admin |
| GET | `/api/admin/installs` | Admin |
| POST | `/api/admin/login` | Public |
| GET | `/api/admin/me` | Admin |
| GET | `/api/admin/overview` | Admin |
| GET | `/api/admin/series` | Admin |
| GET | `/api/admin/users` | Admin |

## /api/agriculture

| Method | Address | Who can use it |
|---|---|---|
| POST | `/api/agriculture/auto-log-input` | Signed in |
| GET | `/api/agriculture/farms` | Signed in |
| POST | `/api/agriculture/farms` | Signed in |
| GET | `/api/agriculture/farms/:farmId/seasons` | Signed in |
| POST | `/api/agriculture/farms/:farmId/seasons` | Signed in |
| PUT | `/api/agriculture/farms/:id` | Signed in |
| DELETE | `/api/agriculture/farms/:id` | Signed in |
| PUT | `/api/agriculture/inputs/:id` | Signed in |
| DELETE | `/api/agriculture/inputs/:id` | Signed in |
| PUT | `/api/agriculture/labour/:id` | Signed in |
| DELETE | `/api/agriculture/labour/:id` | Signed in |
| PUT | `/api/agriculture/outputs/:id` | Signed in |
| DELETE | `/api/agriculture/outputs/:id` | Signed in |
| PUT | `/api/agriculture/seasons/:id` | Signed in |
| DELETE | `/api/agriculture/seasons/:id` | Signed in |
| GET | `/api/agriculture/seasons/:seasonId/inputs` | Signed in |
| POST | `/api/agriculture/seasons/:seasonId/inputs` | Signed in |
| GET | `/api/agriculture/seasons/:seasonId/labour` | Signed in |
| POST | `/api/agriculture/seasons/:seasonId/labour` | Signed in |
| GET | `/api/agriculture/seasons/:seasonId/outputs` | Signed in |
| POST | `/api/agriculture/seasons/:seasonId/outputs` | Signed in |
| GET | `/api/agriculture/seasons/:seasonId/profitability` | Signed in |

## /api/analytics

| Method | Address | Who can use it |
|---|---|---|
| POST | `/api/analytics/simulate` | Signed in |
| GET | `/api/analytics/spending-trends` | Signed in |

## /api/app

| Method | Address | Who can use it |
|---|---|---|
| GET | `/api/app/config` | Public |
| POST | `/api/app/ping` | Public |

## /api/auth

| Method | Address | Who can use it |
|---|---|---|
| POST | `/api/auth/forgot-password` | Public |
| POST | `/api/auth/login` | Public |
| POST | `/api/auth/register` | Public |
| POST | `/api/auth/resend-code` | Public |
| POST | `/api/auth/reset-password` | Public |
| POST | `/api/auth/staff-login` | Public |
| GET | `/api/auth/verify-activation` | Public |
| POST | `/api/auth/verify-email` | Public |

## /api/business

| Method | Address | Who can use it |
|---|---|---|
| GET | `/api/business` | Signed in |
| POST | `/api/business` | Signed in |
| GET | `/api/business/:businessId/branches` | Signed in |
| POST | `/api/business/:businessId/branches` | Signed in |
| PUT | `/api/business/:businessId/branches/:id` | Signed in |
| DELETE | `/api/business/:businessId/branches/:id` | Signed in |
| GET | `/api/business/:businessId/customers` | Signed in |
| POST | `/api/business/:businessId/customers` | Signed in |
| GET | `/api/business/:businessId/customers/:id` | Signed in |
| PUT | `/api/business/:businessId/customers/:id` | Signed in |
| DELETE | `/api/business/:businessId/customers/:id` | Signed in |
| GET | `/api/business/:businessId/employees` | Signed in |
| POST | `/api/business/:businessId/employees` | Signed in |
| PUT | `/api/business/:businessId/employees/:id` | Signed in |
| DELETE | `/api/business/:businessId/employees/:id` | Signed in |
| POST | `/api/business/:businessId/employees/:id/pay` | Signed in |
| GET | `/api/business/:businessId/payments` | Signed in |
| POST | `/api/business/:businessId/payments` | Signed in |
| GET | `/api/business/:businessId/products` | Signed in |
| POST | `/api/business/:businessId/products` | Signed in |
| PUT | `/api/business/:businessId/products/:id` | Signed in |
| DELETE | `/api/business/:businessId/products/:id` | Signed in |
| GET | `/api/business/:businessId/profit-loss` | Signed in |
| GET | `/api/business/:businessId/purchases` | Signed in |
| POST | `/api/business/:businessId/purchases` | Signed in |
| GET | `/api/business/:businessId/reports` | Signed in |
| GET | `/api/business/:businessId/sales` | Signed in |
| POST | `/api/business/:businessId/sales` | Signed in |
| GET | `/api/business/:businessId/sales/:id` | Signed in |
| POST | `/api/business/:businessId/sales/:id/void` | Signed in |
| GET | `/api/business/:businessId/staff` | Signed in |
| POST | `/api/business/:businessId/staff` | Signed in |
| GET | `/api/business/:businessId/staff-activity` | Signed in |
| POST | `/api/business/:businessId/staff-code/regenerate` | Signed in |
| PUT | `/api/business/:businessId/staff-settings` | Signed in |
| PUT | `/api/business/:businessId/staff/:id` | Signed in |
| DELETE | `/api/business/:businessId/staff/:id` | Signed in |
| POST | `/api/business/:businessId/staff/:id/password` | Signed in |
| POST | `/api/business/:businessId/stock/adjust` | Signed in |
| GET | `/api/business/:businessId/stock/movements` | Signed in |
| POST | `/api/business/:businessId/stock/transfer` | Signed in |
| GET | `/api/business/:businessId/suppliers` | Signed in |
| POST | `/api/business/:businessId/suppliers` | Signed in |
| PUT | `/api/business/:businessId/suppliers/:id` | Signed in |
| DELETE | `/api/business/:businessId/suppliers/:id` | Signed in |
| GET | `/api/business/:businessId/transactions` | Signed in |
| POST | `/api/business/:businessId/transactions` | Signed in |
| POST | `/api/business/:businessId/transactions/parse` | Signed in |
| PUT | `/api/business/:id` | Signed in |
| DELETE | `/api/business/:id` | Signed in |
| DELETE | `/api/business/transactions/:id` | Signed in |
| PUT | `/api/business/transactions/:id/category` | Signed in |

## /api/capture

| Method | Address | Who can use it |
|---|---|---|
| POST | `/api/capture/extract` | Signed in |
| GET | `/api/capture/status` | Signed in |

## /api/categories

| Method | Address | Who can use it |
|---|---|---|
| GET | `/api/categories` | Signed in |
| POST | `/api/categories/override` | Signed in |
| DELETE | `/api/categories/override/:keyword` | Signed in |
| GET | `/api/categories/overrides` | Signed in |

## /api/dairy

| Method | Address | Who can use it |
|---|---|---|
| DELETE | `/api/dairy/acaricides/:id` | Signed in |
| GET | `/api/dairy/animals` | Signed in |
| POST | `/api/dairy/animals` | Signed in |
| GET | `/api/dairy/animals/:animalId/acaricides` | Signed in |
| POST | `/api/dairy/animals/:animalId/acaricides` | Signed in |
| GET | `/api/dairy/animals/:animalId/eggs` | Signed in |
| POST | `/api/dairy/animals/:animalId/eggs` | Signed in |
| GET | `/api/dairy/animals/:animalId/events` | Signed in |
| POST | `/api/dairy/animals/:animalId/events` | Signed in |
| GET | `/api/dairy/animals/:animalId/feed` | Signed in |
| POST | `/api/dairy/animals/:animalId/feed` | Signed in |
| GET | `/api/dairy/animals/:animalId/milk` | Signed in |
| POST | `/api/dairy/animals/:animalId/milk` | Signed in |
| GET | `/api/dairy/animals/:animalId/vet` | Signed in |
| POST | `/api/dairy/animals/:animalId/vet` | Signed in |
| GET | `/api/dairy/animals/:id` | Signed in |
| PUT | `/api/dairy/animals/:id` | Signed in |
| DELETE | `/api/dairy/animals/:id` | Signed in |
| DELETE | `/api/dairy/eggs/:id` | Signed in |
| DELETE | `/api/dairy/events/:id` | Signed in |
| PUT | `/api/dairy/feed/:id` | Signed in |
| DELETE | `/api/dairy/feed/:id` | Signed in |
| GET | `/api/dairy/livestock-sales` | Signed in |
| POST | `/api/dairy/livestock-sales` | Signed in |
| DELETE | `/api/dairy/livestock-sales/:id` | Signed in |
| GET | `/api/dairy/milk-sales` | Signed in |
| POST | `/api/dairy/milk-sales` | Signed in |
| PUT | `/api/dairy/milk-sales/:id` | Signed in |
| DELETE | `/api/dairy/milk-sales/:id` | Signed in |
| PUT | `/api/dairy/milk/:id` | Signed in |
| DELETE | `/api/dairy/milk/:id` | Signed in |
| GET | `/api/dairy/overview` | Signed in |
| GET | `/api/dairy/profitability` | Signed in |
| DELETE | `/api/dairy/vet/:id` | Signed in |

## /api/drive

| Method | Address | Who can use it |
|---|---|---|
| POST | `/api/drive/backup` | Signed in |
| GET | `/api/drive/backups` | Signed in |
| POST | `/api/drive/connect` | Signed in |
| POST | `/api/drive/disconnect` | Signed in |

## /api/health

| Method | Address | Who can use it |
|---|---|---|
| GET | `/api/health` | Public |

## /api/insights

| Method | Address | Who can use it |
|---|---|---|
| GET | `/api/insights` | Signed in |
| GET | `/api/insights/anomalies` | Signed in |

## /api/livestock

| Method | Address | Who can use it |
|---|---|---|
| DELETE | `/api/livestock/acaricides/:id` | Signed in |
| GET | `/api/livestock/animals` | Signed in |
| POST | `/api/livestock/animals` | Signed in |
| GET | `/api/livestock/animals/:animalId/acaricides` | Signed in |
| POST | `/api/livestock/animals/:animalId/acaricides` | Signed in |
| GET | `/api/livestock/animals/:animalId/eggs` | Signed in |
| POST | `/api/livestock/animals/:animalId/eggs` | Signed in |
| GET | `/api/livestock/animals/:animalId/events` | Signed in |
| POST | `/api/livestock/animals/:animalId/events` | Signed in |
| GET | `/api/livestock/animals/:animalId/feed` | Signed in |
| POST | `/api/livestock/animals/:animalId/feed` | Signed in |
| GET | `/api/livestock/animals/:animalId/milk` | Signed in |
| POST | `/api/livestock/animals/:animalId/milk` | Signed in |
| GET | `/api/livestock/animals/:animalId/vet` | Signed in |
| POST | `/api/livestock/animals/:animalId/vet` | Signed in |
| GET | `/api/livestock/animals/:id` | Signed in |
| PUT | `/api/livestock/animals/:id` | Signed in |
| DELETE | `/api/livestock/animals/:id` | Signed in |
| DELETE | `/api/livestock/eggs/:id` | Signed in |
| DELETE | `/api/livestock/events/:id` | Signed in |
| PUT | `/api/livestock/feed/:id` | Signed in |
| DELETE | `/api/livestock/feed/:id` | Signed in |
| GET | `/api/livestock/livestock-sales` | Signed in |
| POST | `/api/livestock/livestock-sales` | Signed in |
| DELETE | `/api/livestock/livestock-sales/:id` | Signed in |
| GET | `/api/livestock/milk-sales` | Signed in |
| POST | `/api/livestock/milk-sales` | Signed in |
| PUT | `/api/livestock/milk-sales/:id` | Signed in |
| DELETE | `/api/livestock/milk-sales/:id` | Signed in |
| PUT | `/api/livestock/milk/:id` | Signed in |
| DELETE | `/api/livestock/milk/:id` | Signed in |
| GET | `/api/livestock/overview` | Signed in |
| GET | `/api/livestock/profitability` | Signed in |
| DELETE | `/api/livestock/vet/:id` | Signed in |

## /api/reports

| Method | Address | Who can use it |
|---|---|---|
| DELETE | `/api/reports/:id` | Signed in |
| GET | `/api/reports/download/:id` | Signed in |
| POST | `/api/reports/expenditure` | Signed in |
| POST | `/api/reports/profit-loss` | Signed in |
| GET | `/api/reports/reports` | Signed in |

## /api/security

| Method | Address | Who can use it |
|---|---|---|
| POST | `/api/security/sign-out-everywhere` | Signed in |

## /api/settings

| Method | Address | Who can use it |
|---|---|---|
| DELETE | `/api/settings/account` | Signed in |
| GET | `/api/settings/devices` | Signed in |
| DELETE | `/api/settings/devices/:id` | Signed in |
| PUT | `/api/settings/password` | Signed in |
| PUT | `/api/settings/preferences` | Signed in |
| GET | `/api/settings/profile` | Signed in |
| PUT | `/api/settings/profile` | Signed in |

## /api/staff

| Method | Address | Who can use it |
|---|---|---|
| GET | `/api/staff/me` | Signed in |
| GET | `/api/staff/my-entries` | Signed in |

## /api/subscription

| Method | Address | Who can use it |
|---|---|---|
| POST | `/api/subscription/activate` | Signed in |
| GET | `/api/subscription/audit` | Signed in |
| GET | `/api/subscription/current` | Signed in |
| POST | `/api/subscription/device/register` | Signed in |
| GET | `/api/subscription/devices` | Signed in |
| DELETE | `/api/subscription/devices/:device_id` | Signed in |
| POST | `/api/subscription/generate` | Signed in |
| GET | `/api/subscription/keys` | Signed in |
| DELETE | `/api/subscription/keys/:id` | Signed in |
| GET | `/api/subscription/plans` | Signed in |
| POST | `/api/subscription/share` | Signed in |
| DELETE | `/api/subscription/share/:id` | Signed in |
| GET | `/api/subscription/shared` | Signed in |
| POST | `/api/subscription/validate` | Signed in |

## /api/transactions

| Method | Address | Who can use it |
|---|---|---|
| GET | `/api/transactions` | Signed in |
| DELETE | `/api/transactions/:id` | Signed in |
| PUT | `/api/transactions/:id/category` | Signed in |
| GET | `/api/transactions/filter` | Signed in |
| POST | `/api/transactions/parse` | Signed in |
| POST | `/api/transactions/parse-bulk` | Signed in |
| GET | `/api/transactions/summary` | Signed in |

## Sign-in protection

- Wrong passwords on `POST /api/auth/login`: 5 misses for one email from one address, or 10 misses for one email from anywhere, return 429 for about 15 minutes.
- `POST /api/auth/register`: 10 sign-ups per address per hour, and the password must be at least 8 characters with a letter and a number.
- Every address: 100 requests per minute per client address.
- Admin sign-in: 8 tries per 15 minutes per address.

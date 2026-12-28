# Privacy Notes: Small-Cell Suppression & Differencing Attacks

## What Our Current Guardrail Does
Our query layer (`src/cohort-query.ts` and `src/query-api.ts`) enforces two hard rules:
1. **No row-level or identifier output**: Only aggregate `COUNT(DISTINCT anon_patient_id)` values are ever returned—no `anon_patient_id`, raw IDs, dates, or individual records are exposed.
2. **Minimum cell size (`< 10` suppression)**: Any query returning fewer than `10` distinct patients is blocked (`SUPPRESSED (< 10)` in CLI, HTTP `403` in the API).

---

## Why `< 10` Alone Is Not Enough: Differencing & Multi-Query Linkage Attacks

Even when every individual query returns `>= 10` patients, an attacker can **combine overlapping queries** to isolate a single person by subtraction (**differencing**):

### Example Attack
1. **Query A** (Diagnosis = Diabetes `44054006`): returns **`382`** patients.
2. **Query B** (Diagnosis = Diabetes `44054006` AND HbA1c `<= 12.4%`): returns **`381`** patients.
3. **Inference**: `382 - 381 = 1` patient has Diabetes with HbA1c `> 12.4%`.

By repeating this with slightly shifted thresholds (e.g., `HbA1c > 12.4%` vs `> 12.5%`, or combining age/county/drug filters), an attacker can reconstruct exact lab values, prescription history, or confirm a known individual's presence in the dataset without ever triggering a `< 10` block on any single query.

---

## Practical Mitigations (Production Roadmap)

1. **Complementary Suppression & Minimum Difference Enforcement**
   - Block or suppress not only counts `< 10`, but also any query whose difference from a recently issued superset/subset query is `< 10` (e.g., if `Query A = 382` and `Query B = 381`, suppress `Query B` as well).
2. **Query Auditing & Per-Session Privacy Budgets**
   - Log every query's predicate signature per researcher/token.
   - Enforce rate limits and a cumulative **query similarity / overlap budget** so a user cannot issue hundreds of near-identical range slices (`value > 12.0`, `12.1`, `12.2`, ...).
3. **Output Perturbation (Differential Privacy) or Rounding**
   - Add calibrated **Laplace/Gaussian noise** (Differential Privacy with a strict $\varepsilon$ budget) to returned counts, or round counts to fixed buckets (e.g., nearest multiple of 5) so `382 - 381` cannot be resolved to `1`.
4. **Restricted Query Templates**
   - Disallow arbitrary boolean negation (`NOT`) or unbounded numeric sliding windows; only permit pre-approved clinical buckets (e.g., HbA1c `< 5.7%`, `5.7–6.4%`, `>= 6.5%`).


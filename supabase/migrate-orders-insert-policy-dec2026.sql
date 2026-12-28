-- Close the open "insert" doors — Dec 2026
-- orders, order_items and referral_uses each had an INSERT policy
-- "with check (true)" for every role, so anyone holding the public (anon) key
-- could save a "paid" order straight into the database, or fake referral uses
-- to push a referrer toward a reward. No page inserts these from the browser:
-- the Stripe webhook, QuickBooks checkout, Admin → New Booth Order and the
-- referral helper all use the service role, which ignores RLS. Dropping the
-- policies changes nothing for them. Safe to re-run.
drop policy if exists "Service insert orders"        on orders;
drop policy if exists "Service insert order items"   on order_items;
drop policy if exists "Service insert referral uses" on referral_uses;

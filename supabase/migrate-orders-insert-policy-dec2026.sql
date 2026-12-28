-- Close the open "insert an order" door — Dec 2026
-- orders and order_items each had an INSERT policy "with check (true)" for
-- every role, so anyone holding the public (anon) key could save a "paid"
-- order straight into the database. No page inserts orders from the browser:
-- the Stripe webhook, QuickBooks checkout and Admin → New Booth Order all use
-- the service role, which ignores RLS. Dropping the policies changes nothing
-- for them. Safe to re-run.
drop policy if exists "Service insert orders"      on orders;
drop policy if exists "Service insert order items" on order_items;

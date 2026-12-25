// The clinic's built-in patient: a small online shop with enough rows to make a bad query slow.
// Every value is worked out from the row number, so each visitor gets the same database.

export const SHOP_SQL = `
CREATE TABLE customers (
  id INTEGER PRIMARY KEY,
  name TEXT NOT NULL,
  email TEXT NOT NULL,
  city TEXT NOT NULL,
  joined_at TEXT NOT NULL
);
CREATE TABLE products (
  id INTEGER PRIMARY KEY,
  name TEXT NOT NULL,
  category TEXT NOT NULL,
  price REAL NOT NULL
);
CREATE TABLE orders (
  id INTEGER PRIMARY KEY,
  customer_id INTEGER NOT NULL REFERENCES customers(id),
  status TEXT NOT NULL,
  ordered_at TEXT NOT NULL,
  total REAL NOT NULL
);
CREATE TABLE order_items (
  id INTEGER PRIMARY KEY,
  order_id INTEGER NOT NULL REFERENCES orders(id),
  product_id INTEGER NOT NULL REFERENCES products(id),
  quantity INTEGER NOT NULL
);
WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 20000)
INSERT INTO customers
SELECT i, 'Customer ' || i, 'customer' || i || '@example.com',
  CASE (i * 7919) % 8 WHEN 0 THEN 'Lahore' WHEN 1 THEN 'Karachi' WHEN 2 THEN 'London' WHEN 3 THEN 'Berlin'
    WHEN 4 THEN 'Toronto' WHEN 5 THEN 'Austin' WHEN 6 THEN 'Nairobi' ELSE 'Manila' END,
  date('2023-01-01', '+' || (i % 1400) || ' days')
FROM n;
WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 1000)
INSERT INTO products
SELECT i, 'Product ' || i,
  CASE i % 5 WHEN 0 THEN 'books' WHEN 1 THEN 'garden' WHEN 2 THEN 'kitchen' WHEN 3 THEN 'toys' ELSE 'office' END,
  round(2 + (i * 7919 % 9000) / 100.0, 2)
FROM n;
WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 120000)
INSERT INTO orders
SELECT i, (i * 7919) % 20000 + 1,
  CASE WHEN h < 90 THEN 'delivered' WHEN h < 95 THEN 'cancelled' WHEN h < 98 THEN 'shipped' ELSE 'pending' END,
  datetime('2024-01-01', '+' || (i * 12) || ' minutes'),
  round(5 + (i * 104729 % 50000) / 100.0, 2)
FROM (SELECT i, (i * 2654435761 % 4294967296) / 65536 % 100 AS h FROM n);
WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 240000)
INSERT INTO order_items
SELECT i, (i * 48271) % 120000 + 1, (i * 7919) % 1000 + 1, i % 4 + 1
FROM n;
`;

// The waiting room: six common complaints. "lesson" is what the visitor should learn from it.
export const CASES = [
  {
    id: "customer_history",
    title: "A customer's last orders",
    complaint: "The account page takes longer every month.",
    lesson: "Without an index that matches the filter, every order is read to find six.",
    sql: `SELECT id, ordered_at, total
FROM orders
WHERE customer_id = 1234
ORDER BY ordered_at DESC
LIMIT 20;`,
  },
  {
    id: "date_function",
    title: "One day's sales",
    complaint: "I added an index on the date and nothing changed.",
    lesson: "A function around the column hides it from an index. Compare the bare column with a range.",
    sql: `SELECT COUNT(*) AS orders, ROUND(SUM(total), 2) AS revenue
FROM orders
WHERE date(ordered_at) = '2026-03-14';`,
  },
  {
    id: "pending_queue",
    title: "The pending queue",
    complaint: "The warehouse screen refreshes every few seconds and hurts everything else.",
    lesson: "Column order matters: the equality column first, then the column you range over or sort by.",
    sql: `SELECT id, customer_id, ordered_at
FROM orders
WHERE status = 'pending'
  AND ordered_at >= '2026-09-01'
ORDER BY ordered_at;`,
  },
  {
    id: "spend_per_customer",
    title: "Spend per customer",
    complaint: "Forty customers, and the report still takes ages.",
    lesson: "An inner query that runs once per customer reads the whole table each time, unless an index helps it.",
    sql: `SELECT c.id, c.name,
  (SELECT SUM(o.total) FROM orders o WHERE o.customer_id = c.id) AS spent
FROM customers c
WHERE c.id BETWEEN 1 AND 40;`,
  },
  {
    id: "deep_page",
    title: "Page 5,000 of the list",
    complaint: "Page 1 is quick. Page 5,000 is not.",
    lesson: "OFFSET still reads every row it skips. Start from the last row the visitor saw instead.",
    sql: `SELECT id, customer_id, total
FROM orders
ORDER BY id
LIMIT 20 OFFSET 100000;`,
  },
  {
    id: "email_ending",
    title: "Emails that end in 77",
    complaint: "Which index will fix this search?",
    lesson: "None of the ordinary ones. The pattern starts with a wildcard, so there is no first letter to look up.",
    sql: `SELECT id, name, email
FROM customers
WHERE email LIKE '%77@example.com';`,
  },
];

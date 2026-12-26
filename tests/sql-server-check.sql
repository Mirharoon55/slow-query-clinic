-- Does SQL Server use the indexes the clinic tested on SQLite? Builds its own small shop, counts the pages
-- each query reads (logical reads), and removes the shop again. Run it on a test server:
--   sqlcmd -S "(localdb)\MSSQLLocalDB" -E -I -i tests/sql-server-check.sql
SET NOCOUNT ON;
IF DB_ID('slow_query_clinic_check') IS NOT NULL
BEGIN
  RAISERROR('A database named slow_query_clinic_check exists. Look at it, then drop it yourself.', 16, 1);
  SET NOEXEC ON;
END;
GO
CREATE DATABASE slow_query_clinic_check;
GO
USE slow_query_clinic_check;
GO
CREATE TABLE customers (id int PRIMARY KEY, name varchar(100) NOT NULL, email varchar(200) NOT NULL, city varchar(50) NOT NULL, joined_at date NOT NULL);
CREATE TABLE orders (id int PRIMARY KEY, customer_id int NOT NULL, status varchar(20) NOT NULL, ordered_at datetime2(0) NOT NULL, total decimal(10, 2) NOT NULL);
WITH n AS (SELECT TOP 20000 ROW_NUMBER() OVER (ORDER BY (SELECT 1)) AS i FROM sys.all_columns a CROSS JOIN sys.all_columns b)
INSERT customers SELECT i, CONCAT('Customer ', i), CONCAT('customer', i, '@example.com'), 'Lahore', DATEADD(day, i % 1400, '2023-01-01') FROM n;
WITH n AS (SELECT TOP 120000 ROW_NUMBER() OVER (ORDER BY (SELECT 1)) AS i FROM sys.all_columns a CROSS JOIN sys.all_columns b),
mixed AS (SELECT i, (i * 2654435761 % 4294967296) / 65536 % 100 AS part FROM n)
INSERT orders
SELECT i, (i * 7919) % 20000 + 1, CASE WHEN part < 90 THEN 'delivered' WHEN part < 95 THEN 'cancelled' WHEN part < 98 THEN 'shipped' ELSE 'pending' END,
  DATEADD(minute, i * 12, '2024-01-01'), ROUND(5 + (i * 104729 % 50000) / 100.0, 2) FROM mixed;
ALTER TABLE orders REBUILD;
GO
CREATE PROCEDURE last_orders AS SELECT id, ordered_at, total FROM orders WHERE customer_id = 1234 ORDER BY ordered_at DESC OFFSET 0 ROWS FETCH NEXT 20 ROWS ONLY;
GO
CREATE PROCEDURE one_day AS SELECT COUNT(*) AS orders, ROUND(SUM(total), 2) AS revenue FROM orders WHERE ordered_at >= '2026-03-14' AND ordered_at < '2026-03-15';
GO
CREATE PROCEDURE pending AS SELECT id, customer_id, ordered_at FROM orders WHERE status = 'pending' AND ordered_at >= '2026-09-01' ORDER BY ordered_at;
GO
CREATE PROCEDURE spend AS SELECT c.id, c.name, (SELECT SUM(o.total) FROM orders o WHERE o.customer_id = c.id) AS spent FROM customers c WHERE c.id BETWEEN 1 AND 40;
GO
CREATE TABLE results (step int IDENTITY, query varchar(20), index_tested varchar(120), pages int);
GO
-- Runs a query with one index in place and stores how many pages of the buffer pool it read.
CREATE PROCEDURE measure @query sysname, @index nvarchar(200) AS
BEGIN
  DECLARE @sql nvarchar(400) = N'CREATE INDEX ix_test ON orders ' + @index;
  IF @index <> '' EXEC (@sql);
  EXEC sp_recompile @query;
  EXEC @query;
  INSERT results (query, index_tested, pages)
  SELECT @query, @index, last_logical_reads FROM sys.dm_exec_procedure_stats WHERE database_id = DB_ID() AND object_id = OBJECT_ID(@query);
  IF @index <> '' DROP INDEX ix_test ON orders;
END;
GO
EXEC measure 'last_orders', '';
EXEC measure 'last_orders', '(customer_id)';
EXEC measure 'one_day', '';
EXEC measure 'one_day', '(ordered_at)';
EXEC measure 'one_day', '(ordered_at) INCLUDE (total)';
EXEC measure 'pending', '';
EXEC measure 'pending', '(status, ordered_at)';
EXEC measure 'pending', '(status, ordered_at) INCLUDE (customer_id)';
EXEC measure 'pending', '(ordered_at) WHERE status = ''pending''';
EXEC measure 'pending', '(ordered_at) INCLUDE (customer_id) WHERE status = ''pending''';
EXEC measure 'pending', '(status, ordered_at, customer_id)';
EXEC measure 'spend', '';
EXEC measure 'spend', '(customer_id)';
EXEC measure 'spend', '(customer_id, total)';
GO
PRINT 'RESULTS';
SELECT query, index_tested, pages FROM results ORDER BY step;
GO
USE master;
DROP DATABASE slow_query_clinic_check;
GO

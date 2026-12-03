INSERT INTO customers (id, name) VALUES
  (1, 'Asha'), (2, 'Ben'), (3, 'Sam'), (4, 'Sam'), (5, 'Zoe');

INSERT INTO orders (id, customer_id, total_cents, status) VALUES
  (1, 1, 5000, 'paid'),
  (2, 1, 2000, 'refunded'),
  (3, 2, 3000, 'paid'),
  (4, 3, 3000, 'paid'),
  (5, 4, 1000, 'paid'),
  (6, 4,  500, 'pending');

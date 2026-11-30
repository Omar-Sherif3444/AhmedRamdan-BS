-- Deferred payment (credit): the customer was served and owes the amount. Not money received.
-- Its own file because Postgres will not use a new enum value in the transaction that adds it.
alter type pay_method add value if not exists 'deferred';

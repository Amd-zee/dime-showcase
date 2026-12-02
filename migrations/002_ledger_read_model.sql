-- Every read derives the signed movement from source entries. No stored balances.
CREATE VIEW dime.signed_entries AS
SELECT e.*, p.handle AS payer, r.handle AS reporter,
  CASE p.handle WHEN 'MemberOne' THEN e.amount_paisa::numeric ELSE -e.amount_paisa::numeric END AS movement
FROM dime.ledger_entries e
JOIN dime.members p ON p.id = e.payer_id
JOIN dime.members r ON r.id = e.reporter_id;
REVOKE ALL ON dime.signed_entries FROM PUBLIC;

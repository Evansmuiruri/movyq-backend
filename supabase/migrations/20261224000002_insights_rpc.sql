CREATE INDEX IF NOT EXISTS idx_transactions_user_date
    ON public.transactions(user_id, transaction_date);

CREATE OR REPLACE FUNCTION public.get_personal_insights(
    p_user_id BIGINT,
    p_start_date TIMESTAMPTZ
)
RETURNS JSONB
LANGUAGE SQL
SECURITY INVOKER
SET search_path = public
AS $$
    WITH summary AS (
        SELECT
            COALESCE(SUM(CASE WHEN type IN ('received', 'deposit') THEN amount ELSE 0 END), 0) AS total_income,
            COALESCE(SUM(CASE WHEN type IN ('sent', 'airtime', 'till', 'withdraw') THEN amount ELSE 0 END), 0) AS total_expenses,
            COUNT(*) AS total_transactions
        FROM public.transactions
        WHERE user_id = p_user_id
          AND transaction_date >= to_char(p_start_date, 'YYYY-MM-DD')
    ), categories AS (
        SELECT category, COUNT(*) AS count, SUM(amount) AS total
        FROM public.transactions
        WHERE user_id = p_user_id
          AND transaction_date >= to_char(p_start_date, 'YYYY-MM-DD')
          AND type NOT IN ('received', 'deposit')
        GROUP BY category
        ORDER BY total DESC
        LIMIT 10
    ), anomalies AS (
        SELECT t.id, t.user_id, t.type, t.amount, t.counterparty, t.category,
               t.description, t.raw_message, t.transaction_date, t.created_at, t.updated_at
        FROM public.transactions AS t
        WHERE t.user_id = p_user_id
          AND t.amount > 1000
          AND t.amount > (
              SELECT COALESCE(AVG(amount), 0) * 2
              FROM public.transactions
              WHERE user_id = p_user_id
          )
        ORDER BY t.amount DESC
        LIMIT 10
    )
    SELECT jsonb_build_object(
        'summary', (SELECT to_jsonb(s) FROM summary AS s),
        'categories', COALESCE(
            (SELECT jsonb_agg(to_jsonb(c) ORDER BY c.total DESC) FROM categories AS c),
            '[]'::jsonb
        ),
        'anomalies', COALESCE(
            (SELECT jsonb_agg(to_jsonb(a) ORDER BY a.amount DESC) FROM anomalies AS a),
            '[]'::jsonb
        )
    );
$$;

REVOKE ALL ON FUNCTION public.get_personal_insights(BIGINT, TIMESTAMPTZ) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.get_personal_insights(BIGINT, TIMESTAMPTZ) TO service_role;

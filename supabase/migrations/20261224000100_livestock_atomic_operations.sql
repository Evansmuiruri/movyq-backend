CREATE OR REPLACE FUNCTION public.record_livestock_mortality(
    p_owner_id BIGINT,
    p_animal_id BIGINT,
    p_event_date TEXT,
    p_quantity DOUBLE PRECISION,
    p_notes TEXT DEFAULT NULL
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog
AS $function$
DECLARE
    v_animal public.animals%ROWTYPE;
    v_event public.livestock_events%ROWTYPE;
    v_deaths BIGINT;
    v_remaining BIGINT;
BEGIN
    IF p_owner_id IS NULL OR p_owner_id <= 0
       OR p_animal_id IS NULL OR p_animal_id <= 0
       OR p_event_date IS NULL OR btrim(p_event_date) = '' THEN
        RAISE EXCEPTION 'Owner, animal, and event date are required'
            USING ERRCODE = '22023';
    END IF;

    IF p_quantity IS NOT NULL AND (
        p_quantity <= 0
        OR p_quantity::TEXT IN ('NaN', 'Infinity', '-Infinity')
    ) THEN
        RAISE EXCEPTION 'Mortality quantity must be positive'
            USING ERRCODE = '22023';
    END IF;

    SELECT * INTO v_animal
    FROM public.animals
    WHERE id = p_animal_id
    FOR UPDATE;

    IF NOT FOUND THEN
        RAISE EXCEPTION 'Animal not found' USING ERRCODE = 'P0002';
    END IF;
    IF v_animal.user_id <> p_owner_id THEN
        RAISE EXCEPTION 'Access denied' USING ERRCODE = '42501';
    END IF;
    IF v_animal.status IS DISTINCT FROM 'active' THEN
        RAISE EXCEPTION 'Only active animals or flocks can record mortality'
            USING ERRCODE = '55000';
    END IF;

    IF COALESCE(v_animal.is_flock, 0) = 1 THEN
        IF p_quantity IS NULL OR v_animal.quantity < 1 THEN
            RAISE EXCEPTION 'Flock mortality requires a positive bird count'
                USING ERRCODE = '22023';
        END IF;
        v_deaths := floor(p_quantity)::BIGINT;
        IF v_deaths < 1 THEN
            RAISE EXCEPTION 'Enter how many birds died'
                USING ERRCODE = '22023';
        END IF;
        IF v_deaths > v_animal.quantity THEN
            RAISE EXCEPTION 'Mortality quantity exceeds current flock size'
                USING ERRCODE = '22023';
        END IF;

        v_remaining := v_animal.quantity - v_deaths;
        UPDATE public.animals
        SET quantity = v_remaining,
            status = CASE WHEN v_remaining = 0 THEN 'deceased' ELSE status END,
            updated_at = now()
        WHERE id = v_animal.id
        RETURNING * INTO v_animal;
    ELSE
        v_deaths := 1;
        UPDATE public.animals
        SET status = 'deceased',
            updated_at = now()
        WHERE id = v_animal.id
        RETURNING * INTO v_animal;
    END IF;

    INSERT INTO public.livestock_events (
        animal_id,
        event_type,
        event_date,
        quantity,
        notes
    )
    VALUES (
        v_animal.id,
        'mortality',
        p_event_date,
        v_deaths,
        p_notes
    )
    RETURNING * INTO v_event;

    RETURN jsonb_build_object(
        'event', to_jsonb(v_event),
        'animal', to_jsonb(v_animal)
    );
END;
$function$;

CREATE OR REPLACE FUNCTION public.delete_livestock_mortality(
    p_owner_id BIGINT,
    p_event_id BIGINT
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog
AS $function$
DECLARE
    v_event public.livestock_events%ROWTYPE;
    v_animal public.animals%ROWTYPE;
    v_restore BIGINT;
BEGIN
    IF p_owner_id IS NULL OR p_owner_id <= 0
       OR p_event_id IS NULL OR p_event_id <= 0 THEN
        RAISE EXCEPTION 'Owner and event ID are required'
            USING ERRCODE = '22023';
    END IF;

    SELECT * INTO v_event
    FROM public.livestock_events
    WHERE id = p_event_id
    FOR UPDATE;

    IF NOT FOUND THEN
        RAISE EXCEPTION 'Mortality record not found' USING ERRCODE = 'P0002';
    END IF;
    IF v_event.event_type <> 'mortality' THEN
        RAISE EXCEPTION 'Record is not a mortality event'
            USING ERRCODE = '22023';
    END IF;

    SELECT * INTO v_animal
    FROM public.animals
    WHERE id = v_event.animal_id
    FOR UPDATE;

    IF NOT FOUND THEN
        RAISE EXCEPTION 'Animal not found' USING ERRCODE = 'P0002';
    END IF;
    IF v_animal.user_id <> p_owner_id THEN
        RAISE EXCEPTION 'Access denied' USING ERRCODE = '42501';
    END IF;
    IF v_animal.status IS DISTINCT FROM 'active'
       AND v_animal.status IS DISTINCT FROM 'deceased'
       AND v_animal.status IS DISTINCT FROM 'sold' THEN
        RAISE EXCEPTION 'Animal status does not allow mortality reversal'
            USING ERRCODE = '55000';
    END IF;

    IF COALESCE(v_animal.is_flock, 0) = 1 THEN
        v_restore := floor(COALESCE(v_event.quantity, 0))::BIGINT;
        IF v_restore < 0 THEN
            RAISE EXCEPTION 'Mortality quantity cannot be negative'
                USING ERRCODE = '22023';
        END IF;
        UPDATE public.animals
        SET quantity = quantity + v_restore,
            status = CASE WHEN status = 'deceased' THEN 'active' ELSE status END,
            updated_at = now()
        WHERE id = v_animal.id
        RETURNING * INTO v_animal;
    ELSIF v_animal.status = 'deceased' THEN
        UPDATE public.animals
        SET status = 'active',
            updated_at = now()
        WHERE id = v_animal.id
        RETURNING * INTO v_animal;
    END IF;

    DELETE FROM public.livestock_events WHERE id = v_event.id;

    RETURN jsonb_build_object(
        'event', to_jsonb(v_event),
        'animal', to_jsonb(v_animal)
    );
END;
$function$;

CREATE OR REPLACE FUNCTION public.record_livestock_sale_with_stock(
    p_owner_id BIGINT,
    p_animal_id BIGINT,
    p_product_type TEXT,
    p_sale_date TEXT,
    p_quantity DOUBLE PRECISION,
    p_unit TEXT,
    p_unit_price DOUBLE PRECISION,
    p_total_revenue DOUBLE PRECISION,
    p_buyer_name TEXT DEFAULT NULL,
    p_buyer_phone TEXT DEFAULT NULL,
    p_payment_method TEXT DEFAULT NULL,
    p_notes TEXT DEFAULT NULL
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog
AS $function$
DECLARE
    v_animal public.animals%ROWTYPE;
    v_sale public.livestock_sales%ROWTYPE;
    v_units BIGINT;
    v_remaining BIGINT;
BEGIN
    IF p_owner_id IS NULL OR p_owner_id <= 0
       OR p_animal_id IS NULL OR p_animal_id <= 0
       OR p_sale_date IS NULL OR btrim(p_sale_date) = '' THEN
        RAISE EXCEPTION 'Owner, animal, and sale date are required'
            USING ERRCODE = '22023';
    END IF;
    IF p_product_type IS NULL
       OR p_product_type NOT IN ('eggs', 'live_animal', 'birds', 'meat', 'manure', 'other') THEN
        RAISE EXCEPTION 'Unsupported livestock sale product type'
            USING ERRCODE = '22023';
    END IF;
    IF p_quantity IS NULL OR p_quantity <= 0
       OR p_quantity::TEXT IN ('NaN', 'Infinity', '-Infinity') THEN
        RAISE EXCEPTION 'Sale quantity must be positive'
            USING ERRCODE = '22023';
    END IF;
    IF p_unit_price IS NULL OR p_unit_price < 0
       OR p_unit_price::TEXT IN ('NaN', 'Infinity', '-Infinity')
       OR p_total_revenue IS NULL OR p_total_revenue < 0
       OR p_total_revenue::TEXT IN ('NaN', 'Infinity', '-Infinity') THEN
        RAISE EXCEPTION 'Sale price and revenue must be non-negative finite numbers'
            USING ERRCODE = '22023';
    END IF;

    SELECT * INTO v_animal
    FROM public.animals
    WHERE id = p_animal_id
    FOR UPDATE;

    IF NOT FOUND THEN
        RAISE EXCEPTION 'Animal not found' USING ERRCODE = 'P0002';
    END IF;
    IF v_animal.user_id <> p_owner_id THEN
        RAISE EXCEPTION 'Access denied' USING ERRCODE = '42501';
    END IF;
    IF v_animal.status IS DISTINCT FROM 'active' THEN
        RAISE EXCEPTION 'Only active animals or flocks can be sold from stock'
            USING ERRCODE = '55000';
    END IF;

    IF COALESCE(v_animal.is_flock, 0) = 1 THEN
        v_units := floor(p_quantity)::BIGINT;
        IF v_units < 1 THEN
            RAISE EXCEPTION 'Flock stock sales require at least one whole animal'
                USING ERRCODE = '22023';
        END IF;
        IF v_units > v_animal.quantity THEN
            RAISE EXCEPTION 'Sale quantity exceeds current flock size'
                USING ERRCODE = '22023';
        END IF;
        v_remaining := v_animal.quantity - v_units;
        UPDATE public.animals
        SET quantity = v_remaining,
            status = CASE WHEN v_remaining = 0 THEN 'sold' ELSE status END,
            updated_at = now()
        WHERE id = v_animal.id
        RETURNING * INTO v_animal;
    ELSE
        UPDATE public.animals
        SET status = 'sold',
            updated_at = now()
        WHERE id = v_animal.id
        RETURNING * INTO v_animal;
    END IF;

    INSERT INTO public.livestock_sales (
        user_id,
        animal_id,
        product_type,
        sale_date,
        quantity,
        unit,
        unit_price,
        total_revenue,
        buyer_name,
        buyer_phone,
        payment_method,
        notes
    )
    VALUES (
        p_owner_id,
        v_animal.id,
        p_product_type,
        p_sale_date,
        p_quantity,
        p_unit,
        p_unit_price,
        p_total_revenue,
        p_buyer_name,
        p_buyer_phone,
        p_payment_method,
        p_notes
    )
    RETURNING * INTO v_sale;

    RETURN jsonb_build_object(
        'sale', to_jsonb(v_sale),
        'animal', to_jsonb(v_animal)
    );
END;
$function$;

REVOKE ALL ON FUNCTION public.record_livestock_mortality(
    BIGINT, BIGINT, TEXT, DOUBLE PRECISION, TEXT
) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.delete_livestock_mortality(
    BIGINT, BIGINT
) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.record_livestock_sale_with_stock(
    BIGINT, BIGINT, TEXT, TEXT, DOUBLE PRECISION, TEXT, DOUBLE PRECISION,
    DOUBLE PRECISION, TEXT, TEXT, TEXT, TEXT
) FROM PUBLIC, anon, authenticated;

GRANT EXECUTE ON FUNCTION public.record_livestock_mortality(
    BIGINT, BIGINT, TEXT, DOUBLE PRECISION, TEXT
) TO service_role;
GRANT EXECUTE ON FUNCTION public.delete_livestock_mortality(
    BIGINT, BIGINT
) TO service_role;
GRANT EXECUTE ON FUNCTION public.record_livestock_sale_with_stock(
    BIGINT, BIGINT, TEXT, TEXT, DOUBLE PRECISION, TEXT, DOUBLE PRECISION,
    DOUBLE PRECISION, TEXT, TEXT, TEXT, TEXT
) TO service_role;

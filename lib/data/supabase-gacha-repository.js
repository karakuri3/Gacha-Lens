import { createAsyncRecordDataSource } from "./repository-contract";
import { catalogMonthRange, normalizeSearchText } from "../domain/catalog-query.js";
import {
  buildEffectiveReleaseQueryPlan,
  buildEffectiveVariantReleaseQueryPlan,
  effectiveReleaseState,
} from "../domain/release-state.js";
import { fetchAllRowsSequential } from "./supabase-pagination.js";

const TABLE_MAP = {
  series: "series",
  variants: "variants",
  marketListings: "market_listings",
  marketObservations: "market_listing_observations",
  xReactions: "x_reactions",
  restockEvents: "restock_events",
  stockReports: "stock_reports",
  importIssues: "import_issues",
  ingestionRuns: "ingestion_runs",
  communityReports: "community_reports",
};

const TABLE_SELECTS = {
  series: "id,slug,name,franchise,brand,category,release_month,release_week,release_date,price,image_url,official_url,is_released,source_type,created_at,updated_at",
  variants: "id,slug,series_id,name,variant_type,rarity,role,image,released,price,brand,release_month,release_week,release_date,official_url,axes,signals,tags,source_type,review_required,created_at,updated_at",
  marketListings: "id,variant_id,matched_variant_id,series_id,title,listing_type,market_review_type,classification_reason,classification_confidence,price,status,source,source_type,source_url,listed_at,sold_at,last_observed_at,confidence,review_required,raw,created_at,updated_at",
  marketObservations: "id,listing_id,variant_id,series_id,price,status,source,observed_at,created_at",
  xReactions: "id,variant_id,matched_variant_id,series_id,source_type,author_type,text,url,posted_at,reposts,likes,quotes,intent_tags,intent_labels,confidence,review_required,created_at,updated_at",
  restockEvents: "id,variant_id,matched_variant_id,series_id,source_type,source_weight,event_type,event_label,classification_reason,classification_keywords,text,region,shop_name,source_url,reported_at,confidence,review_required,raw,created_at,updated_at",
  stockReports: "id,variant_id,matched_variant_id,series_id,source_type,source_weight,status,status_label,text,region,shop_name,source_url,reported_at,confidence,review_required,created_at,updated_at",
  importIssues: "id,issue_type,table_name,record_id,source,source_url,raw,resolved,note,assignee,resolved_at,created_at,updated_at",
  ingestionRuns: "id,task,status,trigger_source,started_at,finished_at,duration_ms,summary,error_message,created_at,updated_at",
  communityReports: "id,variant_id,series_id,report_type,price,shop_name,region,source_url,note,occurred_at,status,confidence,review_required,reviewed_at,created_at,updated_at",
};

const EFFECTIVE_VARIANT_RELEASE_RELATIONS = [
  "release_parent_true:series()",
  "release_parent_not_true:series()",
  "release_parent_past:series()",
  "release_parent_future_or_null:series()",
].join(",");

export function withEffectiveVariantReleaseRelations(select) {
  const value = String(select || "").trim();
  return value ? `${value},${EFFECTIVE_VARIANT_RELEASE_RELATIONS}` : EFFECTIVE_VARIANT_RELEASE_RELATIONS;
}

export function createSupabaseGachaDataSource(supabaseClient, options = {}) {
  const includeImportIssues = options.includeImportIssues !== false;
  const publicCatalogLimit = Number(options.publicCatalogLimit) || 0;
  return createAsyncRecordDataSource({
    name: "supabase",
    async loadRecords() {
      if (!supabaseClient) throw new Error("Supabase client is required");

      const catalogPromise = publicCatalogLimit > 0
        ? fetchLimitedCatalog(supabaseClient, publicCatalogLimit, options.now)
        : Promise.all([
            fetchTable(supabaseClient, TABLE_MAP.series, TABLE_SELECTS.series),
            fetchTable(supabaseClient, TABLE_MAP.variants, TABLE_SELECTS.variants),
          ]).then(([series, variants]) => ({ series, variants }));

      const [
        catalog,
        marketListings,
        xReactions,
        restockEvents,
        stockReports,
        importIssues,
        ingestionRuns,
        communityReports,
      ] = await Promise.all([
        catalogPromise,
        fetchOptionalTable(supabaseClient, TABLE_MAP.marketListings, TABLE_SELECTS.marketListings),
        fetchOptionalTable(supabaseClient, TABLE_MAP.xReactions, TABLE_SELECTS.xReactions),
        fetchOptionalTable(supabaseClient, TABLE_MAP.restockEvents, TABLE_SELECTS.restockEvents),
        fetchOptionalTable(supabaseClient, TABLE_MAP.stockReports, TABLE_SELECTS.stockReports),
        includeImportIssues
          ? fetchTable(supabaseClient, TABLE_MAP.importIssues, TABLE_SELECTS.importIssues)
          : Promise.resolve([]),
        includeImportIssues
          ? fetchRecentRowsStrict(supabaseClient, TABLE_MAP.ingestionRuns, TABLE_SELECTS.ingestionRuns, "started_at", 80)
          : Promise.resolve([]),
        includeImportIssues
          ? fetchRecentRowsStrict(supabaseClient, TABLE_MAP.communityReports, TABLE_SELECTS.communityReports, "created_at", 200)
          : Promise.resolve([]),
      ]);

      return {
        series: catalog.series,
        variants: catalog.variants,
        marketListings,
        xReactions,
        restockEvents,
        stockReports,
        importIssues,
        ingestionRuns,
        communityReports,
      };
    },
  });
}

async function fetchLimitedCatalog(client, limit, now = new Date()) {
  const relationSelect = withEffectiveVariantReleaseRelations(
    `${TABLE_SELECTS.variants},parent:series!inner(${TABLE_SELECTS.series})`
  );
  const releasedLimit = Math.max(1, Math.floor(limit / 2));
  const upcomingLimit = Math.max(1, limit - releasedLimit);
  let releasedQuery = applyPublicVariantFilter(
    client.from(TABLE_MAP.variants).select(relationSelect)
  );
  let upcomingQuery = applyPublicVariantFilter(
    client.from(TABLE_MAP.variants).select(relationSelect)
  );
  releasedQuery = applyEffectiveVariantReleaseFilter(releasedQuery, "released", now);
  upcomingQuery = applyEffectiveVariantReleaseFilter(upcomingQuery, "upcoming", now);
  const [releasedResult, upcomingResult] = await Promise.all([
    releasedQuery
      .order("release_date", { ascending: false, nullsFirst: false })
      .order("updated_at", { ascending: false })
      .limit(releasedLimit),
    upcomingQuery
      .order("release_date", { ascending: true, nullsFirst: false })
      .order("updated_at", { ascending: false })
      .limit(upcomingLimit),
  ]);
  const error = releasedResult.error || upcomingResult.error;
  if (error) throw new Error(`Supabase public catalog fetch failed: ${error.message}`);

  const rows = [...(releasedResult.data ?? []), ...(upcomingResult.data ?? [])];
  return splitCatalogRows([...new Map(rows.map((row) => [row.id, row])).values()]);
}

export async function fetchSupabaseCatalogPage(supabaseClient, options = {}) {
  if (!supabaseClient) throw new Error("Supabase client is required");
  const pageSize = Math.max(1, Math.min(120, Number(options.pageSize) || 120));
  const page = Math.max(1, Number(options.page) || 1);
  const from = (page - 1) * pageSize;
  const queryText = sanitizeSearch(options.q);
  const seriesSearch = queryText ? await findMatchingSeriesContext(supabaseClient, queryText) : { ids: [], broad: false };
  const relationSelect = withEffectiveVariantReleaseRelations(
    `${TABLE_SELECTS.variants},parent:series!inner(${TABLE_SELECTS.series})`
  );
  let query = supabaseClient.from(TABLE_MAP.variants).select(relationSelect, { count: "exact" });
  query = applyPublicVariantFilter(query);

  if (options.release === "released" || options.filter === "released") query = applyEffectiveVariantReleaseFilter(query, "released", options.now);
  if (options.release === "upcoming" || options.filter === "upcoming") query = applyEffectiveVariantReleaseFilter(query, "upcoming", options.now);
  if (options.category) query = query.eq("parent.category", options.category);
  query = applyMonthFilter(query, options.month);
  if (queryText) {
    if (seriesSearch.broad) {
      query = query.or(
        `name.ilike.%${queryText}%,franchise.ilike.%${queryText}%,brand.ilike.%${queryText}%,category.ilike.%${queryText}%`,
        { referencedTable: "parent" }
      );
    } else {
      const clauses = [`name.ilike.%${queryText}%`, `rarity.ilike.%${queryText}%`, `role.ilike.%${queryText}%`, `brand.ilike.%${queryText}%`];
      if (seriesSearch.ids.length) clauses.push(`series_id.in.(${seriesSearch.ids.join(",")})`);
      query = query.or(clauses.join(","));
    }
  }

  query = applyCatalogSort(query, options.sort, Boolean(queryText));
  const result = await query.range(from, from + pageSize - 1);
  if (result.error) throw new Error(`Supabase catalog page fetch failed: ${result.error.message}`);

  const total = result.count ?? 0;
  const lastPage = Math.max(1, Math.ceil(total / pageSize));
  if (total > 0 && page > lastPage) {
    return fetchSupabaseCatalogPage(supabaseClient, { ...options, page: lastPage, pageSize });
  }

  const catalog = splitCatalogRows(result.data ?? []);
  const signals = await fetchSignalsForCatalog(supabaseClient, catalog);
  return {
    records: { ...catalog, ...signals, importIssues: [] },
    total: result.count ?? catalog.variants.length,
    page,
    pageSize,
  };
}

export async function fetchSupabaseParentSeriesSchedulePage(supabaseClient, options = {}) {
  if (!supabaseClient) throw new Error("Supabase client is required");
  const pageSize = Math.max(1, Math.min(60, Number(options.pageSize) || 60));
  const page = Math.max(1, Math.min(1000, Number(options.page) || 1));
  const from = (page - 1) * pageSize;
  let query = supabaseClient.from(TABLE_MAP.series).select(TABLE_SELECTS.series, { count: "exact" });
  query = applyMonthFilter(query, options.month);
  query = query
    .order("release_date", { ascending: true, nullsFirst: false })
    .order("release_month", { ascending: true, nullsFirst: false })
    .order("name", { ascending: true, nullsFirst: false })
    .order("id", { ascending: true });

  const result = await query.range(from, from + pageSize - 1);
  if (result.error) throw new Error(`Supabase parent series schedule page fetch failed: ${result.error.message}`);

  const total = result.count ?? 0;
  const lastPage = Math.max(1, Math.ceil(total / pageSize));
  if (total > 0 && page > lastPage) {
    return fetchSupabaseParentSeriesSchedulePage(supabaseClient, { ...options, page: lastPage, pageSize });
  }

  const series = result.data ?? [];
  const variants = await fetchRowsIn(
    supabaseClient,
    TABLE_MAP.variants,
    TABLE_SELECTS.variants,
    "series_id",
    series.map((row) => row.id).filter(Boolean)
  );
  return {
    records: {
      series,
      variants,
      marketListings: [],
      marketObservations: [],
      xReactions: [],
      restockEvents: [],
      stockReports: [],
      importIssues: [],
    },
    total,
    page,
    pageSize,
  };
}

export async function fetchSupabaseParentSeriesScheduleMonthCount(supabaseClient, options = {}) {
  if (!supabaseClient) throw new Error("Supabase client is required");
  let query = supabaseClient.from(TABLE_MAP.series).select("id", { count: "exact", head: true });
  query = applyMonthFilter(query, options.month);
  const result = await query;
  if (result.error) throw new Error(`Supabase parent series schedule month count failed: ${result.error.message}`);
  return result.count ?? 0;
}

export async function fetchSupabaseParentSeriesCatalogPage(supabaseClient, options = {}) {
  if (!supabaseClient) throw new Error("Supabase client is required");
  const pageSize = Math.max(1, Math.min(120, Number(options.pageSize) || 60));
  const page = Math.max(1, Number(options.page) || 1);
  const from = (page - 1) * pageSize;
  const queryText = sanitizeSearch(options.q);
  let query = supabaseClient.from(TABLE_MAP.series).select(TABLE_SELECTS.series, { count: "exact" });

  if (options.release === "released" || options.filter === "released") query = applyEffectiveReleaseFilter(query, "released", "is_released", "release_date", options.now);
  if (options.release === "upcoming" || options.filter === "upcoming") query = applyEffectiveReleaseFilter(query, "upcoming", "is_released", "release_date", options.now);
  if (options.category) query = query.eq("category", options.category);
  if (options.franchise) query = query.eq("franchise", options.franchise);
  if (options.brand) query = query.eq("brand", options.brand);
  query = applyMonthFilter(query, options.month);
  if (queryText) query = query.or(`name.ilike.%${queryText}%,franchise.ilike.%${queryText}%,brand.ilike.%${queryText}%,category.ilike.%${queryText}%`);

  query = applyCatalogSort(query, options.sort, Boolean(queryText));
  const result = await query.range(from, from + pageSize - 1);
  if (result.error) throw new Error(`Supabase parent series page fetch failed: ${result.error.message}`);

  const total = result.count ?? 0;
  const lastPage = Math.max(1, Math.ceil(total / pageSize));
  if (total > 0 && page > lastPage) {
    return fetchSupabaseParentSeriesCatalogPage(supabaseClient, { ...options, page: lastPage, pageSize });
  }

  const series = result.data ?? [];
  const variants = await fetchRowsIn(
    supabaseClient,
    TABLE_MAP.variants,
    TABLE_SELECTS.variants,
    "series_id",
    series.map((row) => row.id).filter(Boolean)
  );
  const catalog = { series, variants };
  return {
    records: { ...catalog, ...(await fetchSignalsForCatalog(supabaseClient, catalog)), importIssues: [] },
    total: result.count ?? series.length,
    page,
    pageSize,
  };
}

export async function fetchSupabaseParentSeriesByIds(supabaseClient, seriesIds = []) {
  if (!supabaseClient) throw new Error("Supabase client is required");
  const ids = [...new Set((Array.isArray(seriesIds) ? seriesIds : []).map((value) => String(value || "").trim()).filter(Boolean))];
  if (!ids.length) return { series: [], variants: [], marketListings: [], marketObservations: [], xReactions: [], restockEvents: [], stockReports: [], importIssues: [] };

  const series = [];
  for (const idBatch of chunkValues(ids, 100)) {
    const { data, error } = await supabaseClient.from(TABLE_MAP.series).select(TABLE_SELECTS.series).in("id", idBatch);
    if (error) throw new Error(`Supabase public parent series fetch failed: ${error.message}`);
    series.push(...(data ?? []));
  }

  const variants = await fetchRowsIn(
    supabaseClient,
    TABLE_MAP.variants,
    TABLE_SELECTS.variants,
    "series_id",
    series.map((row) => row.id).filter(Boolean)
  );
  const catalog = { series, variants };
  return { ...catalog, ...(await fetchSignalsForCatalog(supabaseClient, catalog)), importIssues: [] };
}

// Discovery detail routes deliberately query one facet at a time. Sitemap generation is
// the only caller allowed to enumerate the entire public variant population.
export async function fetchSupabasePublicDiscoveryFacetSeriesPage(supabaseClient, options = {}) {
  if (!supabaseClient) throw new Error("Supabase client is required");
  const type = options.type === "brand" ? "brand" : options.type === "franchise" ? "franchise" : "";
  const value = String(options.value || "").trim();
  if (!type || !value) return emptyPublicDiscoveryFacetPage(options);

  const pageSize = Math.max(1, Math.min(60, Number(options.pageSize) || 60));
  const requestedPage = Math.max(1, Number(options.page) || 1);
  const relationSelect = `${TABLE_SELECTS.series},variants!inner(id)`;
  let query = supabaseClient
    .from(TABLE_MAP.series)
    .select(relationSelect, { count: "exact" })
    .eq(type, value);
  query = applyPublicVariantRelationFilter(query, "variants");
  const result = await query
    .order("release_date", { ascending: false, nullsFirst: false })
    .order("updated_at", { ascending: false })
    .order("id", { ascending: true })
    .range((requestedPage - 1) * pageSize, requestedPage * pageSize - 1);
  if (result.error) throw new Error(`Supabase public ${type} series fetch failed: ${result.error.message}`);

  const total = result.count ?? 0;
  if (total === 0) return emptyPublicDiscoveryFacetPage({ page: requestedPage, pageSize });
  const totalPages = Math.max(1, Math.ceil(total / pageSize));
  if (requestedPage > totalPages) {
    return fetchSupabasePublicDiscoveryFacetSeriesPage(supabaseClient, { ...options, page: totalPages, pageSize });
  }

  const series = result.data ?? [];
  const seriesIds = series.map((row) => row.id).filter(Boolean);
  const variants = await fetchPublicVariantsBySeriesIds(supabaseClient, seriesIds);
  const publicSeriesIds = new Set(variants.map((row) => row.series_id).filter(Boolean));
  if (publicSeriesIds.size !== seriesIds.length) {
    throw new Error(`Supabase public ${type} series fetch returned an incomplete public page`);
  }

  const catalog = { series, variants };
  const variantCount = await countPublicVariantsForParentFacet(supabaseClient, type, value);
  return {
    records: { ...catalog, ...(await fetchSignalsForCatalog(supabaseClient, catalog)), importIssues: [] },
    total,
    variantCount,
    page: requestedPage,
    pageSize,
    totalPages,
  };
}

export async function fetchSupabasePublicParentSeriesCount(supabaseClient, field, value) {
  const parentField = ["brand", "franchise", "category"].includes(field) ? field : "";
  const parentValue = String(value || "").trim();
  if (!supabaseClient || !parentField || !parentValue) return 0;
  let query = supabaseClient
    .from(TABLE_MAP.series)
    .select("id,variants!inner(id)", { count: "exact", head: true })
    .eq(parentField, parentValue);
  query = applyPublicVariantRelationFilter(query, "variants");
  const result = await query;
  if (result.error) throw new Error(`Supabase public ${parentField} series count failed: ${result.error.message}`);
  return result.count ?? 0;
}

export async function fetchSupabaseRelatedCatalog(supabaseClient, slug, options = {}) {
  if (!supabaseClient || !slug) return null;
  const candidateLimit = Math.max(1, Math.min(24, Number(options.candidateLimit) || 24));
  const relationSelect = `${TABLE_SELECTS.variants},parent:series!inner(${TABLE_SELECTS.series})`;
  const targetResult = await applyPublicVariantFilter(
    supabaseClient.from(TABLE_MAP.variants).select(relationSelect)
  )
    .eq("slug", slug)
    .limit(1)
    .maybeSingle();
  if (targetResult.error) throw new Error(`Supabase related target fetch failed: ${targetResult.error.message}`);
  if (!targetResult.data) return null;

  const target = targetResult.data;
  const parent = target.parent ?? {};
  let candidates = applyPublicVariantFilter(
    supabaseClient.from(TABLE_MAP.variants).select(relationSelect)
  ).neq("id", target.id);
  if (parent.franchise) candidates = candidates.eq("parent.franchise", parent.franchise);
  else if (parent.brand) candidates = candidates.eq("parent.brand", parent.brand);
  else if (parent.category) candidates = candidates.eq("parent.category", parent.category);
  else candidates = candidates.eq("series_id", target.series_id);

  const candidateResult = await candidates
    .order("released", { ascending: false })
    .order("release_date", { ascending: false, nullsFirst: false })
    .order("updated_at", { ascending: false })
    .limit(candidateLimit);
  if (candidateResult.error) throw new Error(`Supabase related candidates fetch failed: ${candidateResult.error.message}`);

  const catalog = splitCatalogRows([target, ...(candidateResult.data ?? [])]);
  return { ...catalog, ...(await fetchSignalsForCatalog(supabaseClient, catalog)), importIssues: [] };
}

export async function fetchSupabaseCatalogCounts(supabaseClient, options = {}) {
  if (!supabaseClient) return null;
  const [series, all, released, upcoming] = await Promise.all([
    countRows(supabaseClient, TABLE_MAP.series),
    countPublicVariants(supabaseClient),
    countPublicVariantsByRelease(supabaseClient, "released", options.now),
    countPublicVariantsByRelease(supabaseClient, "upcoming", options.now),
  ]);
  return { series, all, released, upcoming };
}

export async function fetchSupabaseCategoryCatalog(supabaseClient, options = {}) {
  if (!supabaseClient) return [];
  const categoryRows = await fetchTable(supabaseClient, TABLE_MAP.series, "category");
  const names = [...new Set(categoryRows.map((row) => normalizeSearchText(row.category)).filter(isMeaningfulCategory))];
  const categories = await Promise.all(names.map(async (name) => {
    const [itemCount, upcomingCount, imageResult] = await Promise.all([
      countPublicVariantsByCategory(supabaseClient, name, undefined, options.now),
      countPublicVariantsByCategory(supabaseClient, name, false, options.now),
      applyPublicVariantFilter(
        supabaseClient.from(TABLE_MAP.variants).select("image,parent:series!inner(category,image_url)")
      )
        .eq("parent.category", name)
        .order("updated_at", { ascending: false })
        .limit(1),
    ]);
    if (!itemCount) return null;
    const sample = imageResult.data?.[0];
    return {
      name,
      item_count: itemCount,
      upcoming_count: upcomingCount,
      image_url: sample?.image || sample?.parent?.image_url || "",
    };
  }));

  return categories
    .filter(Boolean)
    .sort((a, b) => b.item_count - a.item_count || a.name.localeCompare(b.name, "ja"));
}

export async function fetchSupabaseUpcomingMonths(supabaseClient, options = {}) {
  if (!supabaseClient) return [];
  let query = applyPublicVariantFilter(
    supabaseClient.from(TABLE_MAP.variants).select(
      withEffectiveVariantReleaseRelations("release_date,release_month,parent:series!inner(release_date,release_month)")
    )
  );
  query = applyEffectiveVariantReleaseFilter(query, "upcoming", options.now);
  const result = await query.order("release_date", { ascending: true, nullsFirst: false });
  if (result.error) throw new Error(`Supabase upcoming month fetch failed: ${result.error.message}`);
  return [...new Set((result.data ?? []).map(toCatalogMonth).filter(Boolean))].sort();
}

export async function fetchSupabaseParentSeriesCategoryCatalog(supabaseClient, options = {}) {
  if (!supabaseClient) return [];
  const rows = await fetchTable(supabaseClient, TABLE_MAP.series, "id,category,image_url,is_released,release_date");
  return collectParentSeriesCategoryCatalog(rows, options.now);
}

export function collectParentSeriesCategoryCatalog(rows = [], now = new Date()) {
  const groups = new Map();
  for (const row of rows) {
    const filterValue = String(row.category || "").trim();
    const name = normalizeSearchText(filterValue);
    if (!isMeaningfulCategory(name)) continue;
    const key = name.toLocaleLowerCase("ja");
    const group = groups.get(key) ?? { name, rawValues: new Set(), series_count: 0, upcoming_count: 0, image_url: "" };
    group.rawValues.add(filterValue);
    group.series_count += 1;
    if (!effectiveReleaseState(row, { now })) group.upcoming_count += 1;
    if (!group.image_url && row.image_url) group.image_url = row.image_url;
    groups.set(key, group);
  }
  return [...groups.values()]
    .filter((group) => group.rawValues.size === 1)
    .map((group) => ({
      name: group.name,
      filter_value: [...group.rawValues][0],
      series_count: group.series_count,
      upcoming_count: group.upcoming_count,
      image_url: group.image_url,
    }))
    .sort((a, b) => b.series_count - a.series_count || a.name.localeCompare(b.name, "ja"));
}

export async function fetchSupabaseParentSeriesScheduleMonths(supabaseClient, options = {}) {
  if (!supabaseClient) return [];
  const months = new Set(await fetchParentSeriesReleaseDateMonths(supabaseClient));
  const pageSize = Math.max(1, Math.min(1000, Number(options.pageSize) || 1000));
  const maxRows = Math.max(pageSize, Math.min(50000, Number(options.maxRows) || 50000));
  const rows = [];

  // release_date がある行の月は上のステップ読みで拾えている。release_month
  // (YYYY-MM形式) が月に寄与するのは release_date が無い行だけなので、
  // 残りはその行だけに絞って読む (全件走査の代替)。
  for (let from = 0; from < maxRows; from += pageSize) {
    const result = await supabaseClient
      .from(TABLE_MAP.series)
      .select("id,release_date,release_month")
      .is("release_date", null)
      .like("release_month", "%____-__%")
      .order("id", { ascending: true })
      .range(from, Math.min(from + pageSize - 1, maxRows - 1));
    if (result.error) throw new Error(`Supabase parent series schedule month fetch failed: ${result.error.message}`);
    const page = result.data ?? [];
    rows.push(...page);
    if (page.length < pageSize) {
      for (const month of collectParentSeriesScheduleMonths(rows)) months.add(month);
      return [...months].sort();
    }
  }

  throw new Error(`Parent series schedule month source exceeds ${maxRows} rows`);
}

async function fetchParentSeriesReleaseDateMonths(supabaseClient) {
  // release_date は date 型なので常に YYYY-MM-DD 形式。月ごとに先頭の1行だけを
  // 辿れば distinct な月をすべて列挙でき、全シリーズ行を読む必要はない。
  const months = [];
  let cursor = null;
  for (let step = 0; step < 1200; step += 1) {
    let query = supabaseClient
      .from(TABLE_MAP.series)
      .select("release_date")
      .not("release_date", "is", null)
      .order("release_date", { ascending: true })
      .limit(1);
    if (cursor) query = query.gte("release_date", cursor);
    const result = await query;
    if (result.error) throw new Error(`Supabase parent series schedule month fetch failed: ${result.error.message}`);
    const row = (result.data ?? [])[0];
    if (!row) return months;
    const month = toArchiveCatalogMonth({ release_date: row.release_date, release_month: "" });
    if (!month || (months.length && month <= months[months.length - 1])) {
      throw new Error("Parent series schedule month stepping did not advance");
    }
    months.push(month);
    cursor = nextCatalogMonthStart(month);
  }

  throw new Error("Parent series schedule month stepping exceeded 1200 months");
}

function nextCatalogMonthStart(month) {
  const year = Number(month.slice(0, 4));
  const monthNumber = Number(month.slice(5, 7));
  return monthNumber === 12
    ? `${year + 1}-01-01`
    : `${year}-${String(monthNumber + 1).padStart(2, "0")}-01`;
}

export function collectParentSeriesScheduleMonths(rows = []) {
  return [...new Set((rows ?? []).map(toArchiveCatalogMonth).filter(Boolean))].sort();
}

export async function fetchSupabaseUpcomingParentSeriesMonths(supabaseClient, options = {}) {
  if (!supabaseClient) return [];
  let query = supabaseClient
    .from(TABLE_MAP.series)
    .select("release_date,release_month");
  query = applyEffectiveReleaseFilter(query, "upcoming", "is_released", "release_date", options.now);
  const result = await query.order("release_date", { ascending: true, nullsFirst: false });
  if (result.error) throw new Error(`Supabase upcoming parent series month fetch failed: ${result.error.message}`);
  return collectUpcomingParentSeriesMonths(result.data ?? []);
}

export function collectUpcomingParentSeriesMonths(rows = []) {
  return [...new Set((rows ?? []).map(toCatalogMonth).filter(Boolean))].sort();
}

export async function fetchSupabasePublicVariantIdentifiers(supabaseClient, identifiers = []) {
  if (!supabaseClient) return [];
  const select = "id,slug,series_id,parent:series!inner(id)";
  const candidates = [...new Set(identifiers.map((value) => String(value || "").trim()).filter(Boolean))].slice(0, 100);

  if (!candidates.length) {
    const result = await fetchAllPublicVariantRows(supabaseClient, select);
    if (result.error) throw new Error(`Supabase public identifiers fetch failed: ${result.error.message}`);
    return result.data ?? [];
  }

  const [slugResult, idResult] = await Promise.all([
    applyPublicVariantFilter(supabaseClient.from(TABLE_MAP.variants).select(select)).in("slug", candidates),
    applyPublicVariantFilter(supabaseClient.from(TABLE_MAP.variants).select(select)).in("id", candidates),
  ]);
  const error = slugResult.error || idResult.error;
  if (error) throw new Error(`Supabase public identifiers fetch failed: ${error.message}`);
  return [...new Map([...(slugResult.data ?? []), ...(idResult.data ?? [])].map((row) => [row.id, row])).values()];
}

export async function fetchSupabaseReleasedSignalCatalog(supabaseClient, options = {}) {
  if (!supabaseClient) throw new Error("Supabase client is required");
  const signalLimit = Math.max(100, Math.min(3000, Number(options.signalLimit) || 1000));
  const marketCutoff = new Date(Date.now() - 180 * 86400000).toISOString();
  const stockCutoff = new Date(Date.now() - 45 * 86400000).toISOString();
  const [marketResult, stockResult, restockResult] = await Promise.all([
    supabaseClient
      .from(TABLE_MAP.marketListings)
      .select("variant_id")
      .not("variant_id", "is", null)
      .gte("last_observed_at", marketCutoff)
      .order("last_observed_at", { ascending: false })
      .limit(signalLimit),
    supabaseClient
      .from(TABLE_MAP.stockReports)
      .select("variant_id")
      .not("variant_id", "is", null)
      .gte("reported_at", stockCutoff)
      .order("reported_at", { ascending: false })
      .limit(signalLimit),
    supabaseClient
      .from(TABLE_MAP.restockEvents)
      .select("variant_id")
      .not("variant_id", "is", null)
      .gte("reported_at", stockCutoff)
      .order("reported_at", { ascending: false })
      .limit(signalLimit),
  ]);
  const failed = [marketResult, stockResult, restockResult].find((result) => result.error);
  if (failed?.error) throw new Error(`Supabase ranking signals fetch failed: ${failed.error.message}`);

  const variantIds = [...new Set(
    [marketResult.data, stockResult.data, restockResult.data]
      .flat()
      .map((row) => row?.variant_id)
      .filter(Boolean)
  )];
  if (!variantIds.length) return { series: [], variants: [], marketListings: [], xReactions: [], restockEvents: [], stockReports: [] };

  const relationSelect = withEffectiveVariantReleaseRelations(
    `${TABLE_SELECTS.variants},parent:series!inner(${TABLE_SELECTS.series})`
  );
  const rows = [];
  for (const idBatch of chunkValues(variantIds, 100)) {
    let query = applyPublicVariantFilter(
      supabaseClient.from(TABLE_MAP.variants).select(relationSelect)
    );
    query = applyEffectiveVariantReleaseFilter(query, "released", options.now);
    const { data, error } = await query.in("id", idBatch);
    if (error) throw new Error(`Supabase ranking catalog fetch failed: ${error.message}`);
    rows.push(...(data ?? []));
  }
  const catalog = splitCatalogRows(rows);
  return { ...catalog, ...(await fetchSignalsForCatalog(supabaseClient, catalog)), importIssues: [] };
}

export async function fetchSupabaseReleasedVariantRankingCatalog(supabaseClient, options = {}) {
  if (!supabaseClient) throw new Error("Supabase client is required");
  const signalLimit = Math.max(100, Math.min(3000, Number(options.signalLimit) || 1000));
  const now = options.now ? new Date(options.now) : new Date();
  const marketCutoff = new Date(now.getTime() - 180 * 86400000).toISOString();

  const marketResult = await supabaseClient
    .from(TABLE_MAP.marketListings)
    .select("variant_id")
    .eq("review_required", false)
    .not("variant_id", "is", null)
    .gte("last_observed_at", marketCutoff)
    .order("last_observed_at", { ascending: false })
    .limit(signalLimit);
  if (marketResult.error) {
    throw new Error(`Supabase released variant ranking candidate fetch failed: ${marketResult.error.message}`);
  }

  const variantIds = [...new Set((marketResult.data ?? []).map((row) => row?.variant_id).filter(Boolean))];
  if (!variantIds.length) {
    return {
      series: [],
      variants: [],
      marketListings: [],
      marketObservations: [],
      xReactions: [],
      restockEvents: [],
      stockReports: [],
      importIssues: [],
    };
  }

  const relationSelect = withEffectiveVariantReleaseRelations(
    `${TABLE_SELECTS.variants},parent:series!inner(${TABLE_SELECTS.series})`
  );
  const rows = [];
  for (const idBatch of chunkValues(variantIds, 100)) {
    let query = applyPublicVariantFilter(
      supabaseClient.from(TABLE_MAP.variants).select(relationSelect)
    );
    query = applyEffectiveVariantReleaseFilter(query, "released", now);
    const { data, error } = await query.in("id", idBatch);
    if (error) throw new Error(`Supabase released variant ranking catalog fetch failed: ${error.message}`);
    rows.push(...(data ?? []));
  }

  const catalog = splitCatalogRows(rows);
  const releasedSeriesIds = [...new Set(catalog.variants.map((row) => row?.series_id).filter(Boolean))];
  const marketListings = await fetchRowsInWithoutCountBoundedStrict(
    supabaseClient,
    TABLE_MAP.marketListings,
    TABLE_SELECTS.marketListings,
    "series_id",
    releasedSeriesIds,
    (query) => query
      .eq("review_required", false)
      .gte("last_observed_at", marketCutoff)
      .order("last_observed_at", { ascending: false }),
    { maxPagesPerBatch: 2 }
  );

  return {
    ...catalog,
    marketListings,
    marketObservations: [],
    xReactions: [],
    restockEvents: [],
    stockReports: [],
    importIssues: [],
  };
}

export async function fetchSupabaseReleasedSeriesSignalCatalog(supabaseClient, options = {}) {
  if (!supabaseClient) throw new Error("Supabase client is required");
  const signalLimit = Math.max(100, Math.min(3000, Number(options.signalLimit) || 1000));
  const marketCutoff = new Date(Date.now() - 180 * 86400000).toISOString();

  // Released series ranking is driven only by verified complete-set market
  // evidence. Keep candidate discovery bounded and do not fan out through stock,
  // restock, X, unrelated listing types, or request-time exact counts.
  const marketResult = await supabaseClient
    .from(TABLE_MAP.marketListings)
    .select("series_id")
    .eq("listing_type", "complete_set")
    .eq("review_required", false)
    .not("series_id", "is", null)
    .gte("last_observed_at", marketCutoff)
    .order("last_observed_at", { ascending: false })
    .limit(signalLimit);
  if (marketResult.error) throw new Error(`Supabase series ranking market candidates fetch failed: ${marketResult.error.message}`);

  const seriesIds = [...new Set((marketResult.data ?? []).map((row) => row?.series_id).filter(Boolean))];
  if (!seriesIds.length) {
    return {
      series: [],
      variants: [],
      marketListings: [],
      marketObservations: [],
      xReactions: [],
      restockEvents: [],
      stockReports: [],
      importIssues: [],
    };
  }

  const series = [];
  for (const idBatch of chunkValues(seriesIds, 100)) {
    let query = supabaseClient.from(TABLE_MAP.series).select(TABLE_SELECTS.series);
    query = applyEffectiveReleaseFilter(query, "released", "is_released", "release_date", options.now);
    const { data, error } = await query.in("id", idBatch);
    if (error) throw new Error(`Supabase series ranking catalog fetch failed: ${error.message}`);
    series.push(...(data ?? []));
  }

  const releasedSeriesIds = series.map((row) => row.id).filter(Boolean);
  const [variants, marketListings] = await Promise.all([
    fetchRowsInWithoutCount(
      supabaseClient,
      TABLE_MAP.variants,
      TABLE_SELECTS.variants,
      "series_id",
      releasedSeriesIds,
    ),
    fetchRowsInWithoutCount(
      supabaseClient,
      TABLE_MAP.marketListings,
      TABLE_SELECTS.marketListings,
      "series_id",
      releasedSeriesIds,
      (query) => query
        .eq("listing_type", "complete_set")
        .eq("review_required", false)
        .gte("last_observed_at", marketCutoff)
        .order("last_observed_at", { ascending: false }),
    ),
  ]);

  return {
    series,
    variants,
    marketListings,
    marketObservations: [],
    xReactions: [],
    restockEvents: [],
    stockReports: [],
    importIssues: [],
  };
}

export async function fetchSupabaseCatalogVariant(supabaseClient, slug) {
  if (!supabaseClient || !slug) return null;
  const relationSelect = `${TABLE_SELECTS.variants},parent:series!inner(${TABLE_SELECTS.series})`;
  let { data, error } = await applyPublicVariantFilter(
    supabaseClient.from(TABLE_MAP.variants).select(relationSelect)
  )
    .eq("slug", slug)
    .limit(1)
    .maybeSingle();
  if (!data && !error) {
    ({ data, error } = await applyPublicVariantFilter(
      supabaseClient.from(TABLE_MAP.variants).select(relationSelect)
    )
      .eq("id", slug)
      .limit(1)
      .maybeSingle());
  }
  if (error) throw new Error(`Supabase catalog variant fetch failed: ${error.message}`);
  if (!data) return null;
  const siblingResult = await applyPublicVariantFilter(
    supabaseClient.from(TABLE_MAP.variants).select(relationSelect)
  )
    .eq("series_id", data.series_id)
    .order("name", { ascending: true });
  if (siblingResult.error) throw new Error(`Supabase sibling variants fetch failed: ${siblingResult.error.message}`);
  const catalog = splitCatalogRows(siblingResult.data?.length ? siblingResult.data : [data]);
  const targetCatalog = {
    series: catalog.series,
    variants: catalog.variants.filter((variant) => variant.id === data.id),
  };
  const [signals, marketObservations] = await Promise.all([
    fetchSignalsForCatalog(supabaseClient, targetCatalog),
    fetchRowsIn(supabaseClient, TABLE_MAP.marketObservations, TABLE_SELECTS.marketObservations, "variant_id", [data.id]),
  ]);
  return { ...catalog, ...signals, marketObservations, importIssues: [] };
}

export async function fetchSupabaseCatalogSeries(supabaseClient, slug) {
  if (!supabaseClient || !slug) return null;
  let { data, error } = await supabaseClient
    .from(TABLE_MAP.series)
    .select(TABLE_SELECTS.series)
    .eq("slug", slug)
    .limit(1)
    .maybeSingle();
  if (!data && !error) {
    ({ data, error } = await supabaseClient
      .from(TABLE_MAP.series)
      .select(TABLE_SELECTS.series)
      .eq("id", slug)
      .limit(1)
      .maybeSingle());
  }
  if (error) throw new Error(`Supabase catalog series fetch failed: ${error.message}`);
  if (!data) return null;

  const variants = await fetchRowsIn(supabaseClient, TABLE_MAP.variants, TABLE_SELECTS.variants, "series_id", [data.id]);
  const catalog = { series: [data], variants };
  return { ...catalog, ...(await fetchSignalsForCatalog(supabaseClient, catalog)), importIssues: [] };
}

function splitCatalogRows(rows) {
  const seriesById = new Map();
  const variants = [];
  for (const row of rows) {
    const { parent, ...variant } = row;
    if (parent?.id) seriesById.set(parent.id, parent);
    variants.push(variant);
  }
  return { series: [...seriesById.values()], variants };
}

function emptyPublicDiscoveryFacetPage(options = {}) {
  const pageSize = Math.max(1, Math.min(60, Number(options.pageSize) || 60));
  return {
    records: { series: [], variants: [], marketListings: [], marketObservations: [], xReactions: [], restockEvents: [], stockReports: [], importIssues: [] },
    total: 0,
    variantCount: 0,
    page: Math.max(1, Number(options.page) || 1),
    pageSize,
    totalPages: 1,
  };
}

async function fetchPublicVariantsBySeriesIds(client, seriesIds) {
  const ids = [...new Set((seriesIds ?? []).filter(Boolean))];
  if (!ids.length) return [];
  const rows = [];
  for (const idBatch of chunkValues(ids, 100)) {
    const result = await applyPublicVariantFilter(
      client.from(TABLE_MAP.variants).select(TABLE_SELECTS.variants)
    )
      .in("series_id", idBatch)
      .order("name", { ascending: true });
    if (result.error) throw new Error(`Supabase public discovery variants fetch failed: ${result.error.message}`);
    rows.push(...(result.data ?? []));
  }
  return rows;
}

async function countPublicVariantsForParentFacet(client, field, value) {
  const result = await applyPublicVariantFilter(
    client.from(TABLE_MAP.variants).select("id,parent:series!inner(id)", { count: "exact", head: true })
  )
    .eq(`parent.${field}`, value);
  if (result.error) throw new Error(`Supabase public ${field} variant count failed: ${result.error.message}`);
  return result.count ?? 0;
}

function applyPublicVariantRelationFilter(query, relation) {
  return query
    .or("variant_type.is.null,variant_type.neq.provisional", { referencedTable: relation })
    .not(`${relation}.series_id`, "is", null)
    .not(`${relation}.slug`, "is", null)
    .neq(`${relation}.slug`, "")
    .not(`${relation}.name`, "is", null)
    .neq(`${relation}.name`, "");
}

async function fetchSignalsForCatalog(client, catalog) {
  const seriesIds = catalog.series.map((row) => row.id).filter(Boolean);
  const [seriesMarket, seriesX, seriesRestock, seriesStock] = await Promise.all([
    fetchRowsIn(client, TABLE_MAP.marketListings, TABLE_SELECTS.marketListings, "series_id", seriesIds),
    fetchRowsIn(client, TABLE_MAP.xReactions, TABLE_SELECTS.xReactions, "series_id", seriesIds),
    fetchRowsIn(client, TABLE_MAP.restockEvents, TABLE_SELECTS.restockEvents, "series_id", seriesIds),
    fetchRowsIn(client, TABLE_MAP.stockReports, TABLE_SELECTS.stockReports, "series_id", seriesIds),
  ]);
  return {
    marketListings: seriesMarket,
    marketObservations: [],
    xReactions: seriesX,
    restockEvents: seriesRestock,
    stockReports: seriesStock,
  };
}

async function fetchRowsInWithoutCountBoundedStrict(
  client,
  tableName,
  select,
  column,
  values,
  refine = (query) => query,
  options = {}
) {
  if (!values.length) return [];
  const rows = [];
  const pageSize = 1000;
  const maxPagesPerBatch = Math.max(1, Math.min(10, Number(options.maxPagesPerBatch) || 2));

  for (const valueBatch of chunkValues(values, 100)) {
    let complete = false;
    for (let pageIndex = 0; pageIndex < maxPagesPerBatch; pageIndex += 1) {
      const from = pageIndex * pageSize;
      let query = client
        .from(tableName)
        .select(select)
        .in(column, valueBatch);
      query = refine(query);
      const page = await query.range(from, from + pageSize - 1);
      if (page.error) {
        throw new Error(`Supabase bounded ranking rows fetch failed for ${tableName}: ${page.error.message}`);
      }
      const data = page.data ?? [];
      rows.push(...data);
      if (data.length < pageSize) {
        complete = true;
        break;
      }
    }

    if (!complete) {
      const probeFrom = maxPagesPerBatch * pageSize;
      let probeQuery = client
        .from(tableName)
        .select("id")
        .in(column, valueBatch);
      probeQuery = refine(probeQuery);
      const probe = await probeQuery.range(probeFrom, probeFrom);
      if (probe.error) {
        throw new Error(`Supabase bounded ranking overflow probe failed for ${tableName}: ${probe.error.message}`);
      }
      if ((probe.data ?? []).length > 0) {
        throw new Error(`Supabase bounded ranking rows exceeded ${maxPagesPerBatch * pageSize} rows for one candidate batch in ${tableName}`);
      }
    }
  }

  return rows;
}

async function fetchRowsInWithoutCount(client, tableName, select, column, values, refine = (query) => query) {
  if (!values.length) return [];
  const rows = [];
  const pageSize = 1000;

  for (const valueBatch of chunkValues(values, 100)) {
    for (let from = 0; ; from += pageSize) {
      let query = client
        .from(tableName)
        .select(select)
        .in(column, valueBatch);
      query = refine(query);
      const page = await query.range(from, from + pageSize - 1);
      if (page.error) {
        console.warn(`[supabase-gacha] ${tableName} bounded ranking rows unavailable: ${page.error.message}`);
        break;
      }
      const data = page.data ?? [];
      rows.push(...data);
      if (data.length < pageSize) break;
    }
  }

  return rows;
}

async function fetchRowsIn(client, tableName, select, column, values) {
  if (!values.length) return [];
  const rows = [];
  for (const valueBatch of chunkValues(values, 100)) {
    const pageSize = 1000;
    const firstPage = await client
      .from(tableName)
      .select(select, { count: "exact" })
      .in(column, valueBatch)
      .range(0, pageSize - 1);
    if (firstPage.error) {
      console.warn(`[supabase-gacha] ${tableName} catalog signals unavailable: ${firstPage.error.message}`);
      return rows;
    }
    rows.push(...(firstPage.data ?? []));
    const total = firstPage.count ?? firstPage.data?.length ?? 0;
    for (let from = pageSize; from < total; from += pageSize) {
      const page = await client
        .from(tableName)
        .select(select)
        .in(column, valueBatch)
        .range(from, Math.min(total - 1, from + pageSize - 1));
      if (page.error) {
        console.warn(`[supabase-gacha] ${tableName} catalog signal page unavailable: ${page.error.message}`);
        break;
      }
      rows.push(...(page.data ?? []));
    }
  }
  return rows;
}

async function findMatchingSeriesContext(client, q) {
  const { data, error } = await client
    .from(TABLE_MAP.series)
    .select("id")
    .or(`name.ilike.%${q}%,franchise.ilike.%${q}%,brand.ilike.%${q}%,category.ilike.%${q}%`)
    .limit(301);
  if (error) throw new Error(`Supabase parent search failed: ${error.message}`);
  const ids = (data ?? []).map((row) => row.id).filter(Boolean);
  return { ids: ids.slice(0, 300), broad: ids.length > 300 };
}

async function countRows(client, tableName, filters = []) {
  let query = client.from(tableName).select("id", { count: "exact", head: true });
  for (const filter of Array.isArray(filters) ? filters : [filters].filter(Boolean)) {
    query = filter.operator === "neq" ? query.neq(filter.column, filter.value) : query.eq(filter.column, filter.value);
  }
  const { count, error } = await query;
  if (error) throw new Error(`Supabase ${tableName} count failed: ${error.message}`);
  return count ?? 0;
}

async function countPublicVariants(client, filters = []) {
  let query = applyPublicVariantFilter(
    client.from(TABLE_MAP.variants).select("id", { count: "exact", head: true })
  );
  for (const filter of filters) query = query.eq(filter.column, filter.value);
  const { count, error } = await query;
  if (error) throw new Error(`Supabase ${TABLE_MAP.variants} count failed: ${error.message}`);
  return count ?? 0;
}

async function countPublicVariantsByRelease(client, state, now = new Date()) {
  let query = applyPublicVariantFilter(
    client.from(TABLE_MAP.variants).select(withEffectiveVariantReleaseRelations("id"), { count: "exact", head: true })
  );
  query = applyEffectiveVariantReleaseFilter(query, state, now);
  const { count, error } = await query;
  if (error) throw new Error(`Supabase ${TABLE_MAP.variants} ${state} count failed: ${error.message}`);
  return count ?? 0;
}

function applyPublicVariantFilter(query) {
  return query
    .or("variant_type.is.null,variant_type.neq.provisional")
    .not("series_id", "is", null)
    .not("slug", "is", null)
    .neq("slug", "")
    .not("name", "is", null)
    .neq("name", "");
}

export function applyEffectiveReleaseFilter(query, state, booleanColumn = "released", releaseDateColumn = "release_date", now = new Date()) {
  const plan = buildEffectiveReleaseQueryPlan({ state, booleanColumn, releaseDateColumn, now });
  if (!plan) return query;
  let next = query;
  if (plan.eq) next = next.eq(plan.eq[0], plan.eq[1]);
  if (plan.or) next = next.or(plan.or);
  return next;
}

export function applyEffectiveVariantReleaseFilter(query, state, now = new Date()) {
  const plan = buildEffectiveVariantReleaseQueryPlan({ state, now });
  if (!plan) return query;

  let next = query;
  for (const filter of plan.parentFilters) {
    const column = `${filter.alias}.${filter.column}`;
    if (filter.operator === "eq") next = next.eq(column, filter.value);
    else if (filter.operator === "lte") next = next.lte(column, filter.value);
    else if (filter.operator === "or") next = next.or(filter.expression, { referencedTable: filter.alias });
  }
  if (plan.or) next = next.or(plan.or);
  return next;
}

async function fetchAllPublicVariantRows(client, select = "*") {
  const pageSize = 1000;
  const firstPage = await applyPublicVariantFilter(
    client.from(TABLE_MAP.variants).select(select, { count: "exact" })
  ).range(0, pageSize - 1);
  if (firstPage.error) return { data: [], error: firstPage.error };

  const rows = [...(firstPage.data ?? [])];
  const total = firstPage.count ?? rows.length;
  for (let from = pageSize; from < total; from += pageSize) {
    const page = await applyPublicVariantFilter(
      client.from(TABLE_MAP.variants).select(select)
    ).range(from, Math.min(total - 1, from + pageSize - 1));
    if (page.error) return { data: rows, error: page.error };
    rows.push(...(page.data ?? []));
  }
  return { data: rows, error: null };
}

function sanitizeSearch(value) {
  return normalizeSearchText(value, { maxLength: 80 }).replace(/[,%()]/g, "");
}

function applyMonthFilter(query, month) {
  const range = catalogMonthRange(month);
  if (!range) return query;
  const monthNumber = Number(String(month).slice(5, 7));
  return query.or(
    `and(release_date.gte.${range.start},release_date.lt.${range.end}),and(release_date.is.null,release_month.eq.${monthNumber}月),and(release_date.is.null,release_month.eq.${month})`
  );
}

function applyCatalogSort(query, sort, hasQuery) {
  if (sort === "price_asc") return query.order("price", { ascending: true, nullsFirst: false }).order("updated_at", { ascending: false });
  if (sort === "price_desc") return query.order("price", { ascending: false, nullsFirst: false }).order("updated_at", { ascending: false });
  if (sort === "relevance" && hasQuery) return query.order("name", { ascending: true }).order("updated_at", { ascending: false });
  return query.order("release_date", { ascending: false, nullsFirst: false }).order("updated_at", { ascending: false });
}

async function countPublicVariantsByCategory(client, category, released, now = new Date()) {
  let query = applyPublicVariantFilter(
    client.from(TABLE_MAP.variants).select(
      withEffectiveVariantReleaseRelations("id,parent:series!inner(category)"),
      { count: "exact", head: true }
    )
  ).eq("parent.category", category);
  if (typeof released === "boolean") {
    query = applyEffectiveVariantReleaseFilter(query, released ? "released" : "upcoming", now);
  }
  const { count, error } = await query;
  if (error) throw new Error(`Supabase category count failed: ${error.message}`);
  return count ?? 0;
}

function isMeaningfulCategory(value) {
  return Boolean(value && !/^(unknown|その他|未分類|-|なし)$/i.test(value));
}

function toArchiveCatalogMonth(row) {
  const date = String(row?.release_date || "");
  if (/^\d{4}-(0[1-9]|1[0-2])-\d{2}$/.test(date)) return date.slice(0, 7);
  const stored = String(row?.release_month || "").trim();
  return /^\d{4}-(0[1-9]|1[0-2])$/.test(stored) ? stored : "";
}

function toCatalogMonth(row) {
  const date = String(row?.release_date || row?.parent?.release_date || "");
  if (/^\d{4}-\d{2}/.test(date)) return date.slice(0, 7);
  const match = String(row?.release_month || row?.parent?.release_month || "").match(/(\d{4})[^\d]?(\d{1,2})|^(\d{1,2})月/);
  if (!match) return "";
  const now = new Date();
  const month = Number(match[2] || match[3]);
  const year = Number(match[1]) || (month >= now.getMonth() + 1 ? now.getFullYear() : now.getFullYear() + 1);
  return `${year}-${String(month).padStart(2, "0")}`;
}

function chunkValues(values, size) {
  const chunks = [];
  for (let index = 0; index < values.length; index += size) chunks.push(values.slice(index, index + size));
  return chunks;
}

export function toSupabaseTablePayload(records = {}) {
  return {
    [TABLE_MAP.series]: records.series ?? [],
    [TABLE_MAP.variants]: records.variants ?? [],
    [TABLE_MAP.marketListings]: records.marketListings ?? [],
    [TABLE_MAP.xReactions]: records.xReactions ?? [],
    [TABLE_MAP.restockEvents]: records.restockEvents ?? [],
    [TABLE_MAP.stockReports]: records.stockReports ?? [],
    [TABLE_MAP.importIssues]: records.importIssues ?? [],
  };
}

export async function upsertOfficialRecords(supabaseClient, records = {}) {
  if (!supabaseClient) throw new Error("Supabase client is required");
  const payload = toSupabaseTablePayload(records);

  await upsertTable(supabaseClient, TABLE_MAP.series, payload[TABLE_MAP.series]);
  await upsertTable(supabaseClient, TABLE_MAP.variants, payload[TABLE_MAP.variants]);

  return {
    series: payload[TABLE_MAP.series].length,
    variants: payload[TABLE_MAP.variants].length,
  };
}

export async function upsertMarketRecords(supabaseClient, records = {}) {
  if (!supabaseClient) throw new Error("Supabase client is required");
  const payload = toSupabaseTablePayload(records);

  await upsertTable(supabaseClient, TABLE_MAP.marketListings, payload[TABLE_MAP.marketListings]);
  await upsertTable(supabaseClient, TABLE_MAP.importIssues, payload[TABLE_MAP.importIssues]);

  return {
    marketListings: payload[TABLE_MAP.marketListings].length,
    importIssues: payload[TABLE_MAP.importIssues].length,
  };
}

export async function upsertXReactionRecords(supabaseClient, records = {}) {
  if (!supabaseClient) throw new Error("Supabase client is required");
  const payload = toSupabaseTablePayload(records);

  await upsertTable(supabaseClient, TABLE_MAP.xReactions, payload[TABLE_MAP.xReactions]);
  await upsertTable(supabaseClient, TABLE_MAP.importIssues, payload[TABLE_MAP.importIssues]);

  return {
    xReactions: payload[TABLE_MAP.xReactions].length,
    importIssues: payload[TABLE_MAP.importIssues].length,
  };
}

export async function upsertStockSignalRecords(supabaseClient, records = {}) {
  if (!supabaseClient) throw new Error("Supabase client is required");
  const payload = toSupabaseTablePayload(records);

  await upsertTable(supabaseClient, TABLE_MAP.restockEvents, payload[TABLE_MAP.restockEvents]);
  await upsertTable(supabaseClient, TABLE_MAP.stockReports, payload[TABLE_MAP.stockReports]);
  await upsertTable(supabaseClient, TABLE_MAP.importIssues, payload[TABLE_MAP.importIssues]);

  return {
    restockEvents: payload[TABLE_MAP.restockEvents].length,
    stockReports: payload[TABLE_MAP.stockReports].length,
    importIssues: payload[TABLE_MAP.importIssues].length,
  };
}

async function upsertTable(client, tableName, rows = []) {
  if (!rows.length) return;
  const { error } = await client.from(tableName).upsert(rows, { onConflict: "id" });
  if (error) throw new Error(`Supabase ${tableName} upsert failed: ${error.message}`);
}

async function fetchTable(client, tableName, select = "*") {
  const { data, error } = await fetchAllRows(client, tableName, select);
  if (error) {
    throw new Error(`Supabase ${tableName} fetch failed: ${error.message}`);
  }
  return data ?? [];
}

async function fetchOptionalTable(client, tableName, select = "*") {
  const { data, error } = await fetchAllRows(client, tableName, select);
  if (error) {
    console.warn("[supabase-gacha] optional table unavailable", { table: tableName });
    return [];
  }
  return data ?? [];
}

async function fetchRecentRows(client, tableName, select, orderColumn, limit) {
  const { data, error } = await client
    .from(tableName)
    .select(select)
    .order(orderColumn, { ascending: false })
    .limit(limit);
  if (error) {
    console.warn("[supabase-gacha] optional table unavailable", { table: tableName });
    return [];
  }
  return data ?? [];
}

async function fetchRecentRowsStrict(client, tableName, select, orderColumn, limit) {
  const { data, error } = await client
    .from(tableName)
    .select(select)
    .order(orderColumn, { ascending: false })
    .limit(limit);
  if (error) throw new Error(`Supabase ${tableName} fetch failed`);
  return data ?? [];
}

async function fetchAllRows(client, tableName, select = "*") {
  return fetchAllRowsSequential(({ from, to, exactCount }) => {
    const query = client
      .from(tableName)
      .select(select, exactCount ? { count: "exact" } : undefined)
      .order("id", { ascending: true });
    return query.range(from, to);
  });
}

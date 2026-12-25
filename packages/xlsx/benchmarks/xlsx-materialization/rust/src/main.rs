use std::fs;
use std::path::PathBuf;
use std::process::ExitCode;

use serde_json::{json, Value};

use xlsx_materialization_bench::fixture::{
    column_type, generate_dataset, DatasetKind, FixtureStats,
};
use xlsx_materialization_bench::pipeline::{
    generate_edge_fixture, run_c0, run_c1, run_c2, run_c2a, summarize, validate_all, ExportPlan,
    PathMetrics,
};

#[cfg(feature = "alloc-count")]
mod alloc_profile {
    use std::alloc::{GlobalAlloc, Layout, System};
    use std::sync::atomic::{AtomicU64, Ordering};

    static ALLOCS: AtomicU64 = AtomicU64::new(0);
    static BYTES: AtomicU64 = AtomicU64::new(0);
    static LIVE: AtomicU64 = AtomicU64::new(0);
    static PEAK: AtomicU64 = AtomicU64::new(0);

    pub struct CountingAlloc;

    #[global_allocator]
    static GLOBAL: CountingAlloc = CountingAlloc;

    unsafe impl GlobalAlloc for CountingAlloc {
        unsafe fn alloc(&self, layout: Layout) -> *mut u8 {
            let ptr = System.alloc(layout);
            if !ptr.is_null() {
                let size = layout.size() as u64;
                ALLOCS.fetch_add(1, Ordering::Relaxed);
                BYTES.fetch_add(size, Ordering::Relaxed);
                let live = LIVE.fetch_add(size, Ordering::Relaxed) + size;
                PEAK.fetch_max(live, Ordering::Relaxed);
            }
            ptr
        }

        unsafe fn dealloc(&self, ptr: *mut u8, layout: Layout) {
            System.dealloc(ptr, layout);
            LIVE.fetch_sub(layout.size() as u64, Ordering::Relaxed);
        }

        unsafe fn realloc(&self, ptr: *mut u8, layout: Layout, new_size: usize) -> *mut u8 {
            let next = System.realloc(ptr, layout, new_size);
            if !next.is_null() {
                let old = layout.size() as u64;
                let new = new_size as u64;
                ALLOCS.fetch_add(1, Ordering::Relaxed);
                if new >= old {
                    let delta = new - old;
                    BYTES.fetch_add(delta, Ordering::Relaxed);
                    let live = LIVE.fetch_add(delta, Ordering::Relaxed) + delta;
                    PEAK.fetch_max(live, Ordering::Relaxed);
                } else {
                    let delta = old - new;
                    LIVE.fetch_sub(delta, Ordering::Relaxed);
                }
            }
            next
        }
    }

    #[derive(Clone, Copy)]
    pub struct Snapshot {
        allocs: u64,
        bytes: u64,
    }

    #[derive(Clone, Copy)]
    pub struct Delta {
        pub alloc_count: u64,
        pub alloc_bytes: u64,
        pub peak_live_bytes: u64,
    }

    pub fn begin() -> Snapshot {
        let live = LIVE.load(Ordering::Relaxed);
        PEAK.store(live, Ordering::Relaxed);
        let _ = live;
        Snapshot {
            allocs: ALLOCS.load(Ordering::Relaxed),
            bytes: BYTES.load(Ordering::Relaxed),
        }
    }

    pub fn finish(before: Snapshot) -> Delta {
        let live = LIVE.load(Ordering::Relaxed);
        let peak = PEAK.load(Ordering::Relaxed).max(live);
        Delta {
            alloc_count: ALLOCS.load(Ordering::Relaxed).saturating_sub(before.allocs),
            alloc_bytes: BYTES.load(Ordering::Relaxed).saturating_sub(before.bytes),
            peak_live_bytes: peak,
        }
    }
}

use xlsx_materialization_bench::SidecarError;
use xrb1::relation::{RelationColumnType, RelationOptions};

struct Args {
    rows: usize,
    cols: usize,
    dataset: DatasetKind,
    batch_rows: usize,
    warmup: usize,
    runs: usize,
    seed: usize,
    fixture_dir: Option<PathBuf>,
    keep_fixture: bool,
    out: Option<PathBuf>,
    validate_all_frames: bool,
    skip_validation: bool,
}

fn parse_args() -> Result<Args, String> {
    let mut args = Args {
        rows: 500_000,
        cols: 20,
        dataset: DatasetKind::Mixed,
        batch_rows: 2048,
        warmup: 3,
        runs: 5,
        seed: 1,
        fixture_dir: None,
        keep_fixture: false,
        out: None,
        validate_all_frames: false,
        skip_validation: false,
    };
    let argv: Vec<String> = std::env::args().skip(1).collect();
    let mut index = 0usize;
    while index < argv.len() {
        let flag = argv[index].as_str();
        let next = |index: &mut usize| -> Result<String, String> {
            *index += 1;
            argv.get(*index)
                .cloned()
                .ok_or_else(|| format!("缺少参数值：{flag}"))
        };
        match flag {
            "--rows" => args.rows = next(&mut index)?.parse().map_err(|_| "invalid --rows")?,
            "--cols" => args.cols = next(&mut index)?.parse().map_err(|_| "invalid --cols")?,
            "--dataset" => {
                let value = next(&mut index)?;
                args.dataset = DatasetKind::parse(&value)
                    .ok_or_else(|| format!("invalid --dataset: {value}"))?;
            }
            "--batch-rows" => {
                args.batch_rows = next(&mut index)?.parse().map_err(|_| "invalid --batch-rows")?
            }
            "--warmup" => args.warmup = next(&mut index)?.parse().map_err(|_| "invalid --warmup")?,
            "--runs" => args.runs = next(&mut index)?.parse().map_err(|_| "invalid --runs")?,
            "--seed" => args.seed = next(&mut index)?.parse().map_err(|_| "invalid --seed")?,
            "--fixture-dir" => args.fixture_dir = Some(PathBuf::from(next(&mut index)?)),
            "--keep-fixture" => args.keep_fixture = true,
            "--out" => args.out = Some(PathBuf::from(next(&mut index)?)),
            "--validate-all" => args.validate_all_frames = true,
            "--skip-validation" => args.skip_validation = true,
            "--help" | "-h" => {
                return Err("usage: column-reader-poc [--rows N] [--cols N] [--dataset mixed|numeric] [--batch-rows N] [--warmup N] [--runs N] [--seed N] [--fixture-dir DIR] [--keep-fixture] [--out FILE] [--validate-all] [--skip-validation]".into());
            }
            other => return Err(format!("unknown argument: {other}")),
        }
        index += 1;
    }
    if args.rows == 0 || args.cols == 0 || args.batch_rows == 0 || args.runs == 0 {
        return Err("rows/cols/batch-rows/runs must be > 0".into());
    }
    Ok(args)
}

fn plan_options(dataset: DatasetKind) -> RelationOptions {
    match dataset {
        DatasetKind::Numeric => RelationOptions {
            include_formula: false,
            include_cached_value: true,
            preserve_errors: false,
            include_style_index: false,
        },
        DatasetKind::Mixed => RelationOptions {
            include_formula: false,
            include_cached_value: true,
            preserve_errors: true,
            include_style_index: true,
        },
    }
}

fn make_plan(
    stats: &FixtureStats,
    dataset: DatasetKind,
    batch_rows: usize,
) -> Result<ExportPlan, String> {
    let columns: Vec<u32> = (0..stats.cols as u32).collect();
    let mut column_types = Vec::with_capacity(stats.cols);
    for column in 0..stats.cols {
        let name = column_type(dataset, column);
        let kind = RelationColumnType::parse(name)
            .ok_or_else(|| format!("unknown relation type: {name}"))?;
        column_types.push(kind);
    }
    Ok(ExportPlan {
        total_rows: stats.rows,
        batch_rows,
        columns,
        column_types,
        options: plan_options(dataset),
    })
}

fn options_json(options: &RelationOptions) -> Value {
    json!({
        "includeFormula": options.include_formula,
        "includeCachedValue": options.include_cached_value,
        "preserveErrors": options.preserve_errors,
        "includeStyleIndex": options.include_style_index,
    })
}

fn collect_summary(samples: &[PathMetrics]) -> Value {
    let load: Vec<f64> = samples.iter().map(|item| item.load_relation_ms).collect();
    let export: Vec<f64> = samples.iter().map(|item| item.export_total_ms).collect();
    let chunk: Vec<f64> = samples.iter().map(|item| item.chunk_read_ms).collect();
    let aos: Vec<f64> = samples.iter().map(|item| item.aos_convert_ms).collect();
    let build: Vec<f64> = samples.iter().map(|item| item.column_build_ms).collect();
    let frame_convert: Vec<f64> = samples
        .iter()
        .map(|item| item.frame_input_convert_ms)
        .collect();
    let encode: Vec<f64> = samples
        .iter()
        .filter_map(|item| item.encode_ms)
        .collect();
    let file_io: Vec<f64> = samples
        .iter()
        .filter_map(|item| item.direct.as_ref().map(|direct| direct.file_io_ms))
        .collect();
    let scan: Vec<f64> = samples
        .iter()
        .filter_map(|item| item.direct.as_ref().map(|direct| direct.scan_ms))
        .collect();
    let side_sort: Vec<f64> = samples
        .iter()
        .filter_map(|item| item.direct.as_ref().map(|direct| direct.side_sort_ms))
        .collect();
    let mut map = serde_json::Map::new();
    map.insert("loadRelationMs".into(), serde_json::to_value(summarize(&load)).unwrap());
    map.insert("exportTotalMs".into(), serde_json::to_value(summarize(&export)).unwrap());
    map.insert("chunkReadMs".into(), serde_json::to_value(summarize(&chunk)).unwrap());
    map.insert("aosConvertMs".into(), serde_json::to_value(summarize(&aos)).unwrap());
    map.insert("columnBuildMs".into(), serde_json::to_value(summarize(&build)).unwrap());
    if frame_convert.iter().any(|value| *value > 0.0) {
        map.insert(
            "frameInputConvertMs".into(),
            serde_json::to_value(summarize(&frame_convert)).unwrap(),
        );
    }
    if !encode.is_empty() {
        map.insert("encodeMs".into(), serde_json::to_value(summarize(&encode)).unwrap());
    }
    if !file_io.is_empty() {
        map.insert("directFileIoMs".into(), serde_json::to_value(summarize(&file_io)).unwrap());
        map.insert("directScanMs".into(), serde_json::to_value(summarize(&scan)).unwrap());
        map.insert("directSideSortMs".into(), serde_json::to_value(summarize(&side_sort)).unwrap());
    }
    Value::Object(map)
}

fn run(args: &Args) -> Result<Value, SidecarError> {
    let root = if let Some(dir) = &args.fixture_dir {
        dir.clone()
    } else {
        std::env::temp_dir().join(format!(
            "xlsx-materialization-poc-{}-{}-{}-{}",
            args.dataset.as_str(),
            args.rows,
            args.cols,
            args.seed
        ))
    };
    if root.exists() {
        let _ = fs::remove_dir_all(&root);
    }
    fs::create_dir_all(&root)?;
    eprintln!(
        "[poc] generating dataset={} {}x{} chunks={} ...",
        args.dataset.as_str(),
        args.rows,
        args.cols,
        args.rows.div_ceil(256)
    );
    let (paths, stats) = generate_dataset(&root, args.dataset, args.rows, args.cols, args.seed)?;
    let plan = make_plan(&stats, args.dataset, args.batch_rows).map_err(SidecarError::InvalidRequest)?;
    eprintln!(
        "[poc] fixture: stored_cells={} chunk_bytes={:.1}MB chunks={} frames={}",
        stats.stored_cells,
        stats.chunk_bytes as f64 / 1_048_576.0,
        stats.chunks,
        plan.frames()
    );

    let mut parity = json!({ "skipped": args.skip_validation });
    if !args.skip_validation {
        // Edge fixture: exhaustive parity over all frames × 4 option sets.
        let edge_dir = root.join("edge");
        let (edge_paths, edge_rows, edge_columns, edge_types) =
            generate_edge_fixture(&edge_dir)?;
        let edge_options = [
            RelationOptions {
                include_formula: false,
                include_cached_value: true,
                preserve_errors: true,
                include_style_index: true,
            },
            RelationOptions {
                include_formula: true,
                include_cached_value: true,
                preserve_errors: true,
                include_style_index: true,
            },
            RelationOptions {
                include_formula: true,
                include_cached_value: false,
                preserve_errors: false,
                include_style_index: false,
            },
            RelationOptions {
                include_formula: false,
                include_cached_value: false,
                preserve_errors: true,
                include_style_index: false,
            },
        ];
        let mut edge_checked = 0usize;
        for options in edge_options {
            let edge_plan = ExportPlan {
                total_rows: edge_rows,
                batch_rows: 3,
                columns: edge_columns.clone(),
                column_types: edge_types.clone(),
                options,
            };
            edge_checked += validate_all(&edge_paths, &edge_plan, None)
                .map_err(SidecarError::InvalidRequest)?;
        }
        // Main fixture: validate sample or all frames.
        let checked_main = if args.validate_all_frames {
            validate_all(&paths, &plan, None).map_err(SidecarError::InvalidRequest)?
        } else {
            let frames = plan.frames();
            let mut indices = vec![0usize];
            let mid = frames / 2;
            let last = frames - 1;
            if mid != 0 && mid != last {
                indices.push(mid);
            }
            if last != 0 {
                indices.push(last);
            }
            validate_all(&paths, &plan, Some(&indices))
                .map_err(SidecarError::InvalidRequest)?
        };
        eprintln!(
            "[poc] parity: edgeFrames={} mainFrames={} allEqual=true",
            edge_checked, checked_main
        );
        parity = json!({
            "skipped": false,
            "allEqual": true,
            "edgeOptionSets": 4,
            "edgeBatchRows": 3,
            "edgeFrames": edge_checked,
            "mainFrames": checked_main,
            "mainFramesTotal": plan.frames(),
            "mainValidatedAll": args.validate_all_frames,
        });
    }

    // Warmup
    for round in 0..args.warmup {
        eprintln!("[poc] warmup {}/{}", round + 1, args.warmup);
        let _ = run_c0(&paths, &plan)?;
        let _ = run_c1(&paths, &plan)?;
        let _ = run_c2(&paths, &plan)?;
        let _ = run_c2a(&paths, &plan)?;
    }

    let mut c0_samples = Vec::with_capacity(args.runs);
    let mut c1_samples = Vec::with_capacity(args.runs);
    let mut c2_samples = Vec::with_capacity(args.runs);
    let mut c2a_samples = Vec::with_capacity(args.runs);
    let alloc_profile_enabled = cfg!(feature = "alloc-count");
    for round in 0..args.runs {
        #[cfg(feature = "alloc-count")]
        let mut c0 = {
            let before = alloc_profile::begin();
            let mut metrics = run_c0(&paths, &plan)?;
            let delta = alloc_profile::finish(before);
            metrics.alloc_count = Some(delta.alloc_count);
            metrics.alloc_bytes = Some(delta.alloc_bytes);
            metrics.peak_live_bytes = Some(delta.peak_live_bytes);
            metrics
        };
        #[cfg(not(feature = "alloc-count"))]
        let mut c0 = run_c0(&paths, &plan)?;
        #[cfg(feature = "alloc-count")]
        let mut c1 = {
            let before = alloc_profile::begin();
            let mut metrics = run_c1(&paths, &plan)?;
            let delta = alloc_profile::finish(before);
            metrics.alloc_count = Some(delta.alloc_count);
            metrics.alloc_bytes = Some(delta.alloc_bytes);
            metrics.peak_live_bytes = Some(delta.peak_live_bytes);
            metrics
        };
        #[cfg(not(feature = "alloc-count"))]
        let mut c1 = run_c1(&paths, &plan)?;
        #[cfg(feature = "alloc-count")]
        let mut c2 = {
            let before = alloc_profile::begin();
            let mut metrics = run_c2(&paths, &plan)?;
            let delta = alloc_profile::finish(before);
            metrics.alloc_count = Some(delta.alloc_count);
            metrics.alloc_bytes = Some(delta.alloc_bytes);
            metrics.peak_live_bytes = Some(delta.peak_live_bytes);
            metrics
        };
        #[cfg(not(feature = "alloc-count"))]
        let mut c2 = run_c2(&paths, &plan)?;
        #[cfg(feature = "alloc-count")]
        let mut c2a = {
            let before = alloc_profile::begin();
            let mut metrics = run_c2a(&paths, &plan)?;
            let delta = alloc_profile::finish(before);
            metrics.alloc_count = Some(delta.alloc_count);
            metrics.alloc_bytes = Some(delta.alloc_bytes);
            metrics.peak_live_bytes = Some(delta.peak_live_bytes);
            metrics
        };
        #[cfg(not(feature = "alloc-count"))]
        let mut c2a = run_c2a(&paths, &plan)?;
        let _ = (&mut c0, &mut c1, &mut c2, &mut c2a);
        eprintln!(
            "[poc] run {}/{}: C0 total={:.1}ms | C1 total={:.1}ms | C2 build={:.1}ms | C2a direct={:.1}ms convert={:.1}ms encode={:.1}ms total={:.1}ms",
            round + 1,
            args.runs,
            c0.export_total_ms,
            c1.export_total_ms,
            c2.load_relation_ms,
            c2a.column_build_ms,
            c2a.frame_input_convert_ms,
            c2a.encode_ms.unwrap_or(0.0),
            c2a.export_total_ms
        );
        c0_samples.push(c0);
        c1_samples.push(c1);
        c2_samples.push(c2);
        c2a_samples.push(c2a);
    }

    let c0_summary = collect_summary(&c0_samples);
    let c1_summary = collect_summary(&c1_samples);
    let c2_summary = collect_summary(&c2_samples);
    let c2a_summary = collect_summary(&c2a_samples);
    let c0_p50 = c0_summary["loadRelationMs"]["p50Ms"].as_f64().unwrap_or(0.0);
    let c1_p50 = c1_summary["loadRelationMs"]["p50Ms"].as_f64().unwrap_or(0.0);
    let c2_p50 = c2_summary["loadRelationMs"]["p50Ms"].as_f64().unwrap_or(0.0);
    let c2a_p50 = c2a_summary["exportTotalMs"]["p50Ms"].as_f64().unwrap_or(0.0);
    let c2a_p90 = c2a_summary["exportTotalMs"]["p90Ms"].as_f64().unwrap_or(0.0);
    let c0_export_p50 = c0_summary["exportTotalMs"]["p50Ms"].as_f64().unwrap_or(0.0);
    let c1_export_p50 = c1_summary["exportTotalMs"]["p50Ms"].as_f64().unwrap_or(0.0);
    let c0_encode_p50 = c0_summary["encodeMs"]["p50Ms"].as_f64().unwrap_or(0.0);
    let c2_estimated_export_p50 = c2_p50 + c0_encode_p50;

    let report = json!({
        "phase": "column-reader-poc",
        "native": true,
        "allocProfile": if alloc_profile_enabled { "enabled" } else { "off" },
        "host": {
            "platform": std::env::consts::OS,
            "arch": std::env::consts::ARCH,
        },
        "args": {
            "rows": args.rows,
            "cols": args.cols,
            "dataset": args.dataset.as_str(),
            "batchRows": args.batch_rows,
            "warmup": args.warmup,
            "runs": args.runs,
            "seed": args.seed,
        },
        "fixture": stats,
        "plan": {
            "frames": plan.frames(),
            "columns": plan.columns,
            "columnTypes": plan.column_types.iter().map(|kind| kind.as_str()).collect::<Vec<_>>(),
            "options": options_json(&plan.options),
        },
        "parity": parity,
        "results": {
            "C0": { "summary": c0_summary, "samples": c0_samples },
            "C1": { "summary": c1_summary, "samples": c1_samples },
            "C2": { "summary": c2_summary, "samples": c2_samples },
            "C2a": { "summary": c2a_summary, "samples": c2a_samples },
        },
        "delta": {
            "c0LoadRelationP50Ms": c0_p50,
            "c1LoadRelationP50Ms": c1_p50,
            "c2LoadRelationP50Ms": c2_p50,
            "c0ExportTotalP50Ms": c0_export_p50,
            "c1ExportTotalP50Ms": c1_export_p50,
            "c2aExportTotalP50Ms": c2a_p50,
            "c2aExportTotalP90Ms": c2a_p90,
            "c2aSavingPct": if c0_export_p50 > 0.0 { (1.0 - c2a_p50 / c0_export_p50) * 100.0 } else { 0.0 },
            "c1SavingPct": if c0_p50 > 0.0 { (1.0 - c1_p50 / c0_p50) * 100.0 } else { 0.0 },
            "c2SavingPct": if c0_p50 > 0.0 { (1.0 - c2_p50 / c0_p50) * 100.0 } else { 0.0 },
            "c2SpeedupVsC0": if c2_p50 > 0.0 { c0_p50 / c2_p50 } else { 0.0 },
            "c0EncodeP50Ms": c0_encode_p50,
            "c2EstimatedExportTotalP50Ms": c2_estimated_export_p50,
        }
    });

    if !args.keep_fixture && args.fixture_dir.is_none() {
        let _ = fs::remove_dir_all(&root);
    }
    Ok(report)
}

fn main() -> ExitCode {
    let args = match parse_args() {
        Ok(args) => args,
        Err(message) => {
            eprintln!("{message}");
            return ExitCode::from(2);
        }
    };
    match run(&args) {
        Ok(report) => {
            let text = serde_json::to_string_pretty(&report).unwrap_or_default();
            if let Some(out) = &args.out {
                if let Some(parent) = out.parent() {
                    let _ = fs::create_dir_all(parent);
                }
                if let Err(error) = fs::write(out, &text) {
                    eprintln!("write {} failed: {error}", out.display());
                    return ExitCode::from(1);
                }
                eprintln!("[poc] wrote {}", out.display());
            } else {
                println!("{text}");
            }
            ExitCode::SUCCESS
        }
        Err(error) => {
            eprintln!("[poc] failed: {error}");
            ExitCode::from(1)
        }
    }
}

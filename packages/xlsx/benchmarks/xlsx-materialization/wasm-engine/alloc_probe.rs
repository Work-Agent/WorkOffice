// Benchmark/profiling-only global allocator probe overlay.
// Never included in production dist artifacts; injected only via
// `build-wasm.mjs --alloc-profile`.
use std::alloc::{GlobalAlloc, Layout, System};
use std::sync::atomic::{AtomicUsize, Ordering};

static LIVE_BYTES: AtomicUsize = AtomicUsize::new(0);
static PEAK_BYTES: AtomicUsize = AtomicUsize::new(0);
static TOTAL_ALLOCATED_BYTES: AtomicUsize = AtomicUsize::new(0);
static ALLOC_COUNT: AtomicUsize = AtomicUsize::new(0);
static FREE_COUNT: AtomicUsize = AtomicUsize::new(0);

struct CountingAllocator;

impl CountingAllocator {
    fn record_alloc(size: usize) {
        let live = LIVE_BYTES.fetch_add(size, Ordering::Relaxed) + size;
        TOTAL_ALLOCATED_BYTES.fetch_add(size, Ordering::Relaxed);
        ALLOC_COUNT.fetch_add(1, Ordering::Relaxed);
        let mut peak = PEAK_BYTES.load(Ordering::Relaxed);
        while live > peak {
            match PEAK_BYTES.compare_exchange_weak(
                peak,
                live,
                Ordering::Relaxed,
                Ordering::Relaxed,
            ) {
                Ok(_) => break,
                Err(observed) => peak = observed,
            }
        }
    }

    fn record_dealloc(size: usize) {
        LIVE_BYTES.fetch_sub(size, Ordering::Relaxed);
        FREE_COUNT.fetch_add(1, Ordering::Relaxed);
    }
}

unsafe impl GlobalAlloc for CountingAllocator {
    unsafe fn alloc(&self, layout: Layout) -> *mut u8 {
        let ptr = unsafe { System.alloc(layout) };
        if !ptr.is_null() {
            Self::record_alloc(layout.size());
        }
        ptr
    }

    unsafe fn alloc_zeroed(&self, layout: Layout) -> *mut u8 {
        let ptr = unsafe { System.alloc_zeroed(layout) };
        if !ptr.is_null() {
            Self::record_alloc(layout.size());
        }
        ptr
    }

    unsafe fn dealloc(&self, ptr: *mut u8, layout: Layout) {
        unsafe { System.dealloc(ptr, layout) };
        Self::record_dealloc(layout.size());
    }

    unsafe fn realloc(&self, ptr: *mut u8, layout: Layout, new_size: usize) -> *mut u8 {
        let new_ptr = unsafe { System.realloc(ptr, layout, new_size) };
        if !new_ptr.is_null() {
            let old_size = layout.size();
            if new_size >= old_size {
                let diff = new_size - old_size;
                if diff > 0 {
                    Self::record_alloc(diff);
                }
            } else {
                Self::record_dealloc(old_size - new_size);
            }
        }
        new_ptr
    }
}

#[global_allocator]
static ALLOCATOR: CountingAllocator = CountingAllocator;

#[unsafe(no_mangle)]
pub extern "C" fn xlsx_alloc_live_bytes() -> u64 {
    LIVE_BYTES.load(Ordering::Relaxed) as u64
}

#[unsafe(no_mangle)]
pub extern "C" fn xlsx_alloc_peak_bytes() -> u64 {
    PEAK_BYTES.load(Ordering::Relaxed) as u64
}

#[unsafe(no_mangle)]
pub extern "C" fn xlsx_alloc_total_bytes() -> u64 {
    TOTAL_ALLOCATED_BYTES.load(Ordering::Relaxed) as u64
}

#[unsafe(no_mangle)]
pub extern "C" fn xlsx_alloc_count() -> u64 {
    ALLOC_COUNT.load(Ordering::Relaxed) as u64
}

#[unsafe(no_mangle)]
pub extern "C" fn xlsx_free_count() -> u64 {
    FREE_COUNT.load(Ordering::Relaxed) as u64
}

#[unsafe(no_mangle)]
pub extern "C" fn xlsx_alloc_reset_peak() {
    PEAK_BYTES.store(LIVE_BYTES.load(Ordering::Relaxed), Ordering::Relaxed);
}

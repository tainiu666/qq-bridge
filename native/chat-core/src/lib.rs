//! One synchronous, import-free WebAssembly instance per JS isolate.
//! The host writes safe integers to a reusable Float64Array, then reads
//! the returned prefix. Never hold a JS view across a possible memory grow.
mod context;
mod history;
mod keywords;
mod receipts;
mod threads;
mod topics;

use std::cell::RefCell;

const LIMIT: usize = 262_144;
thread_local! {
    static FRAME: RefCell<Vec<f64>> = const { RefCell::new(Vec::new()) };
}

#[no_mangle]
pub extern "C" fn chat_version() -> u32 {
    1
}

#[no_mangle]
pub extern "C" fn reserve(len: usize) -> *mut f64 {
    if len == 0 || len > LIMIT {
        return std::ptr::null_mut();
    }
    FRAME.with(|storage| {
        let mut frame = storage.borrow_mut();
        frame.resize(len, 0.0);
        frame.as_mut_ptr()
    })
}

#[no_mangle]
pub extern "C" fn execute(op: u32) -> i32 {
    FRAME.with(|storage| {
        let mut frame = storage.borrow_mut();
        let mut input = Vec::with_capacity(frame.len());
        for &value in frame.iter() {
            let word = value as u64;
            if word > 9_007_199_254_740_991 || word as f64 != value {
                return -1;
            }
            input.push(word);
        }
        let result = match op {
            1 => context::run(&input),
            2 => threads::run(&input),
            3 => history::run(&input),
            4 => receipts::run(&input),
            5 => keywords::run(&input),
            6 => topics::run(&input),
            _ => None,
        };
        let Some(result) = result else { return -1 };
        if result.len() > frame.len() {
            return -1;
        }
        let len = result.len();
        for (dst, value) in frame.iter_mut().zip(result) {
            *dst = value as f64;
        }
        len as i32
    })
}

//! Encryption of URLs at rest with Windows DPAPI, scoped to the current user
//! (PRD 9.4).
//!
//! Only the full source/final URL is encrypted: query strings can contain
//! signed tokens that must not sit in plain text in SQLite. Everything else in
//! the schema (origin, filename, sizes, state) is not secret.

use crate::error::{EngineError, EngineResult};
use protocol::ReasonCode;

#[cfg(windows)]
mod imp {
    use super::*;
    use std::ptr;

    #[repr(C)]
    struct DataBlob {
        cb_data: u32,
        pb_data: *mut u8,
    }

    #[link(name = "crypt32")]
    extern "system" {
        fn CryptProtectData(
            data_in: *const DataBlob,
            description: *const u16,
            entropy: *const DataBlob,
            reserved: *mut std::ffi::c_void,
            prompt_struct: *mut std::ffi::c_void,
            flags: u32,
            data_out: *mut DataBlob,
        ) -> i32;
        fn CryptUnprotectData(
            data_in: *const DataBlob,
            description: *mut *mut u16,
            entropy: *const DataBlob,
            reserved: *mut std::ffi::c_void,
            prompt_struct: *mut std::ffi::c_void,
            flags: u32,
            data_out: *mut DataBlob,
        ) -> i32;
    }

    #[link(name = "kernel32")]
    extern "system" {
        fn LocalFree(mem: *mut std::ffi::c_void) -> *mut std::ffi::c_void;
    }

    fn dpapi_error(operation: &str) -> EngineError {
        let code = std::io::Error::last_os_error();
        EngineError::new(
            ReasonCode::ProtocolInvalid,
            format!("DPAPI {operation} failed: {code}"),
        )
    }

    pub fn protect(plain: &[u8]) -> EngineResult<Vec<u8>> {
        protect_with_entropy(plain, None)
    }

    fn protect_with_entropy(plain: &[u8], entropy: Option<&[u8]>) -> EngineResult<Vec<u8>> {
        let input = DataBlob {
            cb_data: plain.len() as u32,
            pb_data: plain.as_ptr() as *mut u8,
        };
        let entropy_blob = entropy.map(|e| DataBlob {
            cb_data: e.len() as u32,
            pb_data: e.as_ptr() as *mut u8,
        });
        let mut output = DataBlob {
            cb_data: 0,
            pb_data: ptr::null_mut(),
        };
        let entropy_ptr = entropy_blob
            .as_ref()
            .map(|b| b as *const DataBlob)
            .unwrap_or(ptr::null());
        let ok = unsafe {
            CryptProtectData(
                &input,
                ptr::null(),
                entropy_ptr,
                ptr::null_mut(),
                ptr::null_mut(),
                0x1, // CRYPTPROTECT_UI_FORBIDDEN: never prompt from the host
                &mut output,
            )
        };
        if ok == 0 {
            return Err(dpapi_error("protect"));
        }
        let result =
            unsafe { std::slice::from_raw_parts(output.pb_data, output.cb_data as usize).to_vec() };
        unsafe { LocalFree(output.pb_data as *mut std::ffi::c_void) };
        Ok(result)
    }

    pub fn unprotect(cipher: &[u8]) -> EngineResult<Vec<u8>> {
        let input = DataBlob {
            cb_data: cipher.len() as u32,
            pb_data: cipher.as_ptr() as *mut u8,
        };
        let mut output = DataBlob {
            cb_data: 0,
            pb_data: ptr::null_mut(),
        };
        let ok = unsafe {
            CryptUnprotectData(
                &input,
                ptr::null_mut(),
                ptr::null(),
                ptr::null_mut(),
                ptr::null_mut(),
                0x1,
                &mut output,
            )
        };
        if ok == 0 {
            // The blob was written by another Windows user or is damaged; the
            // job cannot be resumed and must be re-added by the user.
            return Err(EngineError::new(
                ReasonCode::ProtocolInvalid,
                "stored URL could not be decrypted for this user",
            ));
        }
        let result =
            unsafe { std::slice::from_raw_parts(output.pb_data, output.cb_data as usize).to_vec() };
        unsafe { LocalFree(output.pb_data as *mut std::ffi::c_void) };
        Ok(result)
    }
}

#[cfg(not(windows))]
mod imp {
    use super::*;

    pub fn protect(_plain: &[u8]) -> EngineResult<Vec<u8>> {
        Err(EngineError::new(
            ReasonCode::ProtocolInvalid,
            "DPAPI is only available on Windows",
        ))
    }

    pub fn unprotect(_cipher: &[u8]) -> EngineResult<Vec<u8>> {
        Err(EngineError::new(
            ReasonCode::ProtocolInvalid,
            "DPAPI is only available on Windows",
        ))
    }
}

pub use imp::{protect, unprotect};

#[cfg(all(test, windows))]
mod tests {
    use super::*;
    use protocol::ReasonCode;

    #[test]
    fn round_trips_a_url() {
        let url = b"https://example.com/a.zip?signature=very-secret";
        let cipher = protect(url).unwrap();
        assert_ne!(cipher.as_slice(), url.as_slice());
        assert!(!cipher.windows(url.len()).any(|w| w == url));
        let plain = unprotect(&cipher).unwrap();
        assert_eq!(plain, url);
    }

    #[test]
    fn rejects_a_foreign_blob() {
        let err = unprotect(b"not a dpapi blob at all").unwrap_err();
        assert_eq!(err.code, ReasonCode::ProtocolInvalid);
    }
}

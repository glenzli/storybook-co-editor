use crate::infer_local::{check_access, read_json, CredentialScope, LocalConnection, LocalError};
use base64::{engine::general_purpose::STANDARD, Engine};
use image::{codecs::png::PngEncoder, imageops, ExtendedColorType, ImageEncoder, RgbImage};
use reqwest::{multipart, Method};
use serde::Deserialize;
use sha2::{Digest, Sha256};
use std::time::Duration;

use super::payload;

pub(super) const RUNTIME_UNAVAILABLE: &str = "PUBLICATION_WATERMARK_RUNTIME_UNAVAILABLE";
pub(super) const RUNTIME_CREDENTIAL: &str = "PUBLICATION_WATERMARK_RUNTIME_CREDENTIAL";
pub(super) const MODEL_UNAVAILABLE: &str = "PUBLICATION_WATERMARK_MODEL_UNAVAILABLE";
const CAPABILITY: &str = "infer.vision.image-fingerprint@20270102.1";
const ROUTE: &str = "/infer/v1/vision/image-fingerprints";
const MAX_REGION: u32 = 1024;
const MAX_RESIDUAL_JSON: usize = 16 * 1024 * 1024 + 64 * 1024;

pub(super) struct Runtime(LocalConnection);

#[derive(Deserialize)]
struct Availability {
    ready: bool,
}

#[derive(Deserialize)]
struct Extent {
    width: u32,
    height: u32,
}

#[derive(Deserialize)]
struct Output<T> {
    source_revision: String,
    image: Extent,
    #[serde(flatten)]
    result: T,
}

#[derive(Deserialize)]
struct Embed {
    residual: ResidualWire,
}

#[derive(Deserialize)]
struct Decode {
    bit_logits: Vec<f32>,
}

#[derive(Deserialize)]
struct ResidualWire {
    encoding: String,
    sha256: String,
    data_base64: String,
    width: u32,
    height: u32,
}

pub(super) struct Residual {
    width: u32,
    height: u32,
    deltas: Vec<[f32; 3]>,
}

fn access(error: LocalError) -> String {
    match error {
        LocalError::Unavailable => RUNTIME_UNAVAILABLE,
        LocalError::Credential => RUNTIME_CREDENTIAL,
    }
    .into()
}

impl Runtime {
    pub(super) async fn checked() -> Result<Self, String> {
        let connection =
            LocalConnection::connect(Duration::from_secs(50), CredentialScope::PixelSeal)
                .map_err(access)?;
        let response = connection
            .request(Method::GET, ROUTE)
            .header("Infer-Capability-Contract", CAPABILITY)
            .timeout(Duration::from_secs(6))
            .send()
            .await
            .map_err(|_| RUNTIME_UNAVAILABLE)?;
        check_access(&response).map_err(access)?;
        if !response.status().is_success() {
            return Err(MODEL_UNAVAILABLE.into());
        }
        let status: Availability = read_json(response, 64 * 1024).await.map_err(access)?;
        if !status.ready {
            return Err(MODEL_UNAVAILABLE.into());
        }
        Ok(Self(connection))
    }

    pub(super) async fn embed(
        &self,
        region: RgbImage,
        message: [u8; 32],
        strength: f32,
    ) -> Result<Residual, String> {
        let (data, extent, revision) = prepare(region).await?;
        let form = image_form(data, &revision)?
            .text("model", "vision.embed_image_fingerprint")
            .text("message_hex", hex::encode(message))
            .text("strength", strength.to_string());
        let result: Embed = self
            .run("/embed", form, &extent, &revision, MAX_RESIDUAL_JSON)
            .await?;
        tauri::async_runtime::spawn_blocking(move || result.residual.parse(&extent))
            .await
            .map_err(|_| MODEL_UNAVAILABLE)?
    }

    pub(super) async fn decode(&self, region: RgbImage) -> Result<Option<String>, String> {
        let (data, extent, revision) = prepare(region).await?;
        let form = image_form(data, &revision)?.text("model", "vision.decode_image_fingerprint");
        let result: Decode = self
            .run("/decode", form, &extent, &revision, 64 * 1024)
            .await?;
        if result.bit_logits.len() != payload::BIT_COUNT
            || result.bit_logits.iter().any(|logit| !logit.is_finite())
        {
            return Err(MODEL_UNAVAILABLE.into());
        }
        Ok(payload::decode(&result.bit_logits))
    }

    async fn run<T: serde::de::DeserializeOwned>(
        &self,
        endpoint: &str,
        form: multipart::Form,
        extent: &Extent,
        revision: &str,
        limit: usize,
    ) -> Result<T, String> {
        let response = self
            .0
            .request(Method::POST, &format!("{ROUTE}{endpoint}"))
            .header("Infer-Capability-Contract", CAPABILITY)
            .multipart(form)
            .send()
            .await
            .map_err(|_| RUNTIME_UNAVAILABLE)?;
        check_access(&response).map_err(access)?;
        if !response.status().is_success() {
            return Err(MODEL_UNAVAILABLE.into());
        }
        let output: Output<T> = read_json(response, limit)
            .await
            .map_err(|_| MODEL_UNAVAILABLE)?;
        if output.source_revision != revision
            || output.image.width != extent.width
            || output.image.height != extent.height
        {
            return Err(MODEL_UNAVAILABLE.into());
        }
        Ok(output.result)
    }
}

async fn prepare(region: RgbImage) -> Result<(Vec<u8>, Extent, String), String> {
    tauri::async_runtime::spawn_blocking(move || {
        let (width, height) = region.dimensions();
        let max = width.max(height);
        let region = if max > MAX_REGION {
            let scale = |extent| {
                ((u64::from(extent) * u64::from(MAX_REGION) + u64::from(max / 2)) / u64::from(max))
                    .max(1) as u32
            };
            imageops::resize(
                &region,
                scale(width),
                scale(height),
                imageops::FilterType::Triangle,
            )
        } else {
            region
        };
        let (width, height) = region.dimensions();
        let mut bytes = Vec::new();
        PngEncoder::new(&mut bytes)
            .write_image(region.as_raw(), width, height, ExtendedColorType::Rgb8)
            .map_err(|_| MODEL_UNAVAILABLE)?;
        let revision = hex::encode(Sha256::digest(&bytes));
        Ok((bytes, Extent { width, height }, revision))
    })
    .await
    .map_err(|_| MODEL_UNAVAILABLE)?
}

fn image_form(data: Vec<u8>, revision: &str) -> Result<multipart::Form, String> {
    let image = multipart::Part::bytes(data)
        .file_name("region.png")
        .mime_str("image/png")
        .map_err(|_| MODEL_UNAVAILABLE)?;
    Ok(multipart::Form::new()
        .part("image", image)
        .text("source_revision", revision.to_owned())
        .text("image_orientation", "display_pixels_orientation_normalized")
        .text("metadata", r#"{"infer.placement":"local_only","infer.prefer":"local","infer.offline_required":"true","infer.fallback":"none","infer.max_cost_usd":"0"}"#))
}

impl ResidualWire {
    fn parse(self, extent: &Extent) -> Result<Residual, String> {
        if self.encoding != "srgb_rgb_f32le_delta_v1"
            || self.width != extent.width
            || self.height != extent.height
        {
            return Err(MODEL_UNAVAILABLE.into());
        }
        let bytes = STANDARD
            .decode(self.data_base64)
            .map_err(|_| MODEL_UNAVAILABLE)?;
        if bytes.len() != (extent.width * extent.height * 12) as usize
            || hex::encode(Sha256::digest(&bytes)) != self.sha256
        {
            return Err(MODEL_UNAVAILABLE.into());
        }
        let mut deltas = Vec::with_capacity(bytes.len() / 12);
        for sample in bytes.chunks_exact(12) {
            let channels = std::array::from_fn(|index| {
                f32::from_le_bytes(sample[4 * index..4 * index + 4].try_into().unwrap())
            });
            if !channels.iter().all(|value| (-1.0..=1.0).contains(value)) {
                return Err(MODEL_UNAVAILABLE.into());
            }
            deltas.push(channels);
        }
        Ok(Residual {
            width: self.width,
            height: self.height,
            deltas,
        })
    }
}

impl Residual {
    pub(super) fn at(&self, x: u32, y: u32, width: u32, height: u32) -> [f32; 3] {
        let at = |x, y| self.deltas[(y * self.width + x) as usize];
        if width == self.width && height == self.height {
            return at(x, y);
        }
        let sample = |pixel, new, old| {
            let p =
                ((pixel as f32 + 0.5) * old as f32 / new as f32 - 0.5).clamp(0.0, (old - 1) as f32);
            (p.floor() as u32, p.ceil() as u32, p.fract())
        };
        let (x0, x1, u) = sample(x, width, self.width);
        let (y0, y1, v) = sample(y, height, self.height);
        let [top_left, top_right, bottom_left, bottom_right] =
            [at(x0, y0), at(x1, y0), at(x0, y1), at(x1, y1)];
        std::array::from_fn(|c| {
            let top = top_left[c] + (top_right[c] - top_left[c]) * u;
            let bottom = bottom_left[c] + (bottom_right[c] - bottom_left[c]) * u;
            top + (bottom - top) * v
        })
    }

    #[cfg(test)]
    pub(super) fn fixture(width: u32, height: u32, delta: [f32; 3]) -> Self {
        Self {
            width,
            height,
            deltas: vec![delta; (width * height) as usize],
        }
    }
}

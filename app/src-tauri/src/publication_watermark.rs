//! Detectable publication identifiers. Only a localized, textured region is
//! processed by the configured, local Infer Runtime model.
mod payload;
pub(crate) mod records;
mod runtime;
mod texture;

use crate::publication_image;
use base64::{engine::general_purpose::STANDARD, Engine};
use image::{DynamicImage, ImageFormat, ImageReader, Limits, RgbaImage};
use runtime::Runtime;
use serde::{Deserialize, Serialize};
use std::fs::{self, File};
use std::io::{Cursor, Read};
use std::path::{Path, PathBuf};
use tauri::AppHandle;
use tauri_plugin_fs::FsExt;
use tokio::sync::mpsc;

const MAX_FILE: u64 = 256 * 1024 * 1024;
const MAX_ZIP: u64 = 2 * 1024 * 1024 * 1024;
const MAX_IMAGE: u64 = 64 * 1024 * 1024;
const MIN_DIMENSION: u32 = 192;
const TEXTURE_ERROR: &str = "PUBLICATION_WATERMARK_TEXTURE_INSUFFICIENT";
const ENCODE_ERROR: &str = "PUBLICATION_WATERMARK_ENCODE_FAILED";
const VERIFY_ERROR: &str = "PUBLICATION_WATERMARK_VERIFY_FAILED";
const INPUT_ERROR: &str = "PUBLICATION_WATERMARK_FILE_UNSUPPORTED";
const PASSWORD_ERROR: &str = "PUBLICATION_WATERMARK_PDF_PASSWORD";

fn valid_code(code: &str) -> bool {
    code.len() == 10 && code.bytes().all(|byte| byte.is_ascii_hexdigit())
}

fn raster(bytes: &[u8]) -> Result<RgbaImage, String> {
    if bytes.len() as u64 > MAX_IMAGE {
        return Err(INPUT_ERROR.into());
    }
    let mut reader = ImageReader::new(Cursor::new(bytes))
        .with_guessed_format()
        .map_err(|_| INPUT_ERROR)?;
    if !matches!(
        reader.format(),
        Some(ImageFormat::Png | ImageFormat::Jpeg | ImageFormat::WebP)
    ) {
        return Err(INPUT_ERROR.into());
    }
    let mut limits = Limits::default();
    limits.max_image_width = Some(16_383);
    limits.max_image_height = Some(16_383);
    limits.max_alloc = Some(128 * 1024 * 1024);
    reader.limits(limits);
    Ok(reader.decode().map_err(|_| INPUT_ERROR)?.into_rgba8())
}

#[derive(Clone, Copy, Deserialize)]
#[serde(rename_all = "lowercase")]
pub(crate) enum MarkedImageFormat {
    Png,
    Jpeg,
    Webp,
}

fn encode_image(image: RgbaImage, format: MarkedImageFormat) -> Result<Vec<u8>, String> {
    let image = DynamicImage::ImageRgba8(image);
    let mut bytes = Cursor::new(Vec::new());
    match format {
        MarkedImageFormat::Webp => return publication_image::encode_webp_image(image),
        MarkedImageFormat::Jpeg => {
            image::codecs::jpeg::JpegEncoder::new_with_quality(&mut bytes, 92)
                .encode_image(&DynamicImage::ImageRgb8(image.into_rgb8()))
                .map_err(|_| ENCODE_ERROR)?
        }
        MarkedImageFormat::Png => image
            .write_to(&mut bytes, ImageFormat::Png)
            .map_err(|_| ENCODE_ERROR)?,
    }
    let bytes = bytes.into_inner();
    if bytes.len() as u64 > MAX_IMAGE {
        return Err(ENCODE_ERROR.into());
    }
    Ok(bytes)
}

fn rank(image: &RgbaImage, detail: &[f32]) -> Vec<texture::Tile> {
    texture::rank(image.width(), image.height(), detail)
}

async fn read_code(runtime: &Runtime, bytes: Vec<u8>) -> Result<Option<String>, String> {
    let (image, tiles) = tauri::async_runtime::spawn_blocking(move || {
        let image = raster(&bytes)?;
        let tiles = if image.width().min(image.height()) < MIN_DIMENSION {
            Vec::new()
        } else {
            rank(&image, &texture::measure(&image))
        };
        Ok::<_, String>((image, tiles))
    })
    .await
    .map_err(|_| VERIFY_ERROR)??;
    for tile in tiles {
        if let Some(code) = runtime.decode(tile.crop(&image)).await? {
            return Ok(Some(code));
        }
    }
    Ok(None)
}

async fn mark_image(
    runtime: &Runtime,
    input: Vec<u8>,
    code: &str,
    message: [u8; 32],
    format: MarkedImageFormat,
    is_cover: bool,
) -> Result<Vec<u8>, String> {
    let (mut image, detail, tile, crop) = tauri::async_runtime::spawn_blocking(move || {
        let image = raster(&input)?;
        if image.width().min(image.height()) < MIN_DIMENSION {
            return Err(TEXTURE_ERROR.into());
        }
        let detail = texture::measure(&image);
        let tile = rank(&image, &detail)[0];
        if !tile.can_mark() {
            return Err(TEXTURE_ERROR.to_owned());
        }
        let crop = tile.crop(&image);
        Ok((image, detail, tile, crop))
    })
    .await
    .map_err(|_| ENCODE_ERROR)??;

    let residual = runtime
        .embed(crop, message, if is_cover { 0.40 } else { 0.22 })
        .await?;
    let encoded = tauri::async_runtime::spawn_blocking(move || {
        tile.blend(&mut image, &residual, &detail);
        encode_image(image, format)
    })
    .await
    .map_err(|_| ENCODE_ERROR)??;
    // Verify the exact bytes going into the export, using the same search as a
    // recipient. Successful model execution alone cannot establish a mark.
    if read_code(runtime, encoded.clone()).await?.as_deref() == Some(code) {
        return Ok(encoded);
    }
    Err(ENCODE_ERROR.into())
}

#[tauri::command]
pub(crate) async fn check_publication_watermark() -> Result<(), String> {
    Runtime::checked().await.map(|_| ())
}

#[tauri::command]
pub(crate) async fn encode_watermarked_publication_image(
    png_base64: String,
    code: String,
    format: MarkedImageFormat,
    is_cover: bool,
) -> Result<String, String> {
    if png_base64.len() as u64 > MAX_IMAGE.div_ceil(3) * 4 {
        return Err(INPUT_ERROR.into());
    }
    let code = code.to_ascii_uppercase();
    let message = payload::encode(&code).ok_or(ENCODE_ERROR)?;
    let runtime = Runtime::checked().await?;
    let input = tauri::async_runtime::spawn_blocking(move || {
        STANDARD.decode(png_base64).map_err(|_| INPUT_ERROR)
    })
    .await
    .map_err(|_| ENCODE_ERROR)??;
    let encoded = mark_image(&runtime, input, &code, message, format, is_cover).await?;
    Ok(STANDARD.encode(encoded))
}

#[derive(Debug, Serialize)]
struct PublicationWatermarkMatch {
    code: String,
    page: Option<u32>,
}

#[derive(Serialize)]
pub(crate) struct VerifiedPublicationWatermark {
    #[serde(flatten)]
    matched: PublicationWatermarkMatch,
    records: Option<Vec<records::PublicationWatermarkRecord>>,
}

type PageImages = mpsc::Sender<(Option<u32>, Vec<u8>)>;

fn image_number(path: &str, image_zip: bool) -> Option<u32> {
    let number = if image_zip {
        let (name, extension) = path.rsplit_once('.')?;
        if !matches!(extension, "png" | "jpg" | "webp") {
            return None;
        }
        name.strip_prefix("page-")?
    } else {
        path.strip_prefix("pages/")?.strip_suffix(".webp")?
    };
    if number.is_empty() || !number.bytes().all(|byte| byte.is_ascii_digit()) {
        return None;
    }
    number.parse().ok()
}

fn read_package(path: &Path, image_zip: bool, send: &PageImages) -> Result<(), String> {
    let file = File::open(path).map_err(|_| INPUT_ERROR)?;
    let mut archive = zip::ZipArchive::new(file).map_err(|_| INPUT_ERROR)?;
    let mut pages = archive
        .file_names()
        .filter_map(|name| Some((image_number(name, image_zip)?, name.to_owned())))
        .collect::<Vec<_>>();
    if pages.is_empty() {
        return Err(INPUT_ERROR.into());
    }
    pages.sort_unstable();
    for (page, name) in pages {
        if send.is_closed() {
            break;
        }
        let entry = archive.by_name(&name).map_err(|_| INPUT_ERROR)?;
        if entry.size() > MAX_IMAGE {
            return Err(INPUT_ERROR.into());
        }
        let bytes = read_image(entry)?;
        if send.blocking_send((Some(page), bytes)).is_err() {
            break;
        }
    }
    Ok(())
}

fn read_image(reader: impl Read) -> Result<Vec<u8>, String> {
    let mut bytes = Vec::new();
    reader
        .take(MAX_IMAGE + 1)
        .read_to_end(&mut bytes)
        .map_err(|_| INPUT_ERROR)?;
    if bytes.len() as u64 > MAX_IMAGE {
        return Err(INPUT_ERROR.into());
    }
    Ok(bytes)
}

fn read_pdf(path: &Path, password: Option<&str>, send: &PageImages) -> Result<(), String> {
    let mut pdf = lopdf::Document::load(path).map_err(|_| INPUT_ERROR)?;
    if pdf.is_encrypted() {
        let password = password.ok_or(PASSWORD_ERROR)?;
        pdf.decrypt(password).map_err(|_| PASSWORD_ERROR)?;
    }
    let mut raster_found = false;
    for (page, id) in pdf.get_pages() {
        let Ok(images) = pdf.get_page_images(id) else {
            continue;
        };
        for image in images {
            // The electronic PDF embeds each marked story page as JPEG.
            if image
                .filters
                .as_deref()
                .is_none_or(|filters| filters != ["DCTDecode"])
            {
                continue;
            }
            raster_found = true;
            if image.content.len() as u64 > MAX_IMAGE {
                return Err(INPUT_ERROR.into());
            }
            if send
                .blocking_send((Some(page), image.content.to_vec()))
                .is_err()
            {
                return Ok(());
            }
        }
    }
    if !raster_found {
        return Err(INPUT_ERROR.into());
    }
    Ok(())
}

#[tauri::command]
pub(crate) async fn verify_publication_watermark(
    app: AppHandle,
    path: PathBuf,
    password: Option<String>,
) -> Result<Option<VerifiedPublicationWatermark>, String> {
    let path = path.canonicalize().map_err(|_| INPUT_ERROR)?;
    let extension = path
        .extension()
        .and_then(|ext| ext.to_str())
        .unwrap_or("")
        .to_ascii_lowercase();
    let limit = if extension == "zip" || extension == "scpub" {
        MAX_ZIP
    } else {
        MAX_FILE
    };
    if !app.fs_scope().is_allowed(&path)
        || !fs::metadata(&path).is_ok_and(|meta| meta.is_file() && meta.len() <= limit)
    {
        return Err(INPUT_ERROR.into());
    }

    let runtime = Runtime::checked().await?;
    let (send, mut pages) = mpsc::channel(1);
    let worker = tauri::async_runtime::spawn_blocking(move || match extension.as_str() {
        "scpub" => read_package(&path, false, &send),
        "zip" => read_package(&path, true, &send),
        "pdf" => read_pdf(&path, password.as_deref(), &send),
        "jpg" | "jpeg" | "png" | "webp" => {
            let bytes = read_image(File::open(path).map_err(|_| INPUT_ERROR)?)?;
            let _ = send.blocking_send((None, bytes));
            Ok(())
        }
        _ => Err(INPUT_ERROR.into()),
    });
    while let Some((page, bytes)) = pages.recv().await {
        if let Some(code) = read_code(&runtime, bytes).await? {
            let records = records::read_app_records(&app, &code).ok();
            return Ok(Some(VerifiedPublicationWatermark {
                matched: PublicationWatermarkMatch { code, page },
                records,
            }));
        }
    }
    worker.await.map_err(|_| VERIFY_ERROR)??;
    Ok(None)
}

#[cfg(test)]
mod tests {
    use super::*;
    use image::imageops::FilterType;

    #[test]
    fn portable_image_zip_scans_only_exported_page_names() {
        assert_eq!(image_number("page-0031.png", true), Some(31));
        assert_eq!(image_number("page-0002.jpg", true), Some(2));
        assert_eq!(image_number("page-0008.webp", true), Some(8));
        assert_eq!(image_number("pages/0003.webp", false), Some(3));
        assert_eq!(image_number("other/page-0002.jpg", true), None);
        assert_eq!(image_number("page-../../1.jpg", true), None);
    }

    #[tokio::test]
    #[ignore = "requires an authorized local PixelSeal Runtime and publication image fixtures"]
    async fn live_pixel_seal_readback() {
        let fixtures = PathBuf::from(std::env::var_os("STORYBOOK_PIXELSEAL_FIXTURES").unwrap());
        let runtime = Runtime::checked().await.unwrap();
        let cover = fs::read(fixtures.join("cover.png")).unwrap();
        let body = fs::read(fixtures.join("body.png")).unwrap();
        let flat = fs::read(fixtures.join("flat.png")).unwrap();
        let id = "012345ABCD";
        assert_eq!(
            mark_image(
                &runtime,
                flat,
                id,
                payload::encode(id).unwrap(),
                MarkedImageFormat::Png,
                false
            )
            .await
            .unwrap_err(),
            TEXTURE_ERROR,
        );
        let mut passed_resaves = 0;
        for (source, cover_page) in [(cover, true), (body, false)] {
            let original = raster(&source).unwrap();
            assert!(read_code(&runtime, source.clone()).await.unwrap().is_none());
            for id in ["012345ABCD", "ACE501B363", "5F02963C8A"] {
                let message = payload::encode(id).unwrap();
                for (format, name) in [
                    (MarkedImageFormat::Png, "PNG"),
                    (MarkedImageFormat::Jpeg, "JPEG"),
                    (MarkedImageFormat::Webp, "WebP"),
                ] {
                    let encoded =
                        mark_image(&runtime, source.clone(), id, message, format, cover_page)
                            .await
                            .unwrap();
                    let marked = raster(&encoded).unwrap();
                    if matches!(format, MarkedImageFormat::Png) && cover_page {
                        for y in 18..242 {
                            for x in 258..578 {
                                assert_eq!(
                                    original.get_pixel(x, y),
                                    marked.get_pixel(x, y),
                                    "sky at {x}, {y}"
                                );
                            }
                        }
                    }
                    let reduced = image::imageops::resize(&marked, 768, 768, FilterType::Lanczos3);
                    let recompressed = encode_image(reduced, MarkedImageFormat::Jpeg).unwrap();
                    let resave = read_code(&runtime, recompressed).await.unwrap();
                    assert!(resave.as_deref().is_none_or(|code| code == id));
                    passed_resaves += u32::from(resave.is_some());
                    println!(
                        "verified {name} (cover={cover_page}, {id}); 768px JPEG resave={}",
                        resave.is_some()
                    );
                }
            }
        }
        println!("{passed_resaves}/18 resized and recompressed images detectable");
    }
}

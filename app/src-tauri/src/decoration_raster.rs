use image::{GenericImageView, ImageFormat, ImageReader, Limits};
use std::io::Cursor;

pub(crate) const MAX_EXCHANGE_BYTES: u64 = 32 * 1024 * 1024;
pub(crate) const MAX_EXCHANGE_EDGE: u32 = 4096;

fn reader(bytes: &[u8]) -> Result<ImageReader<Cursor<&[u8]>>, String> {
    if bytes.len() as u64 > MAX_EXCHANGE_BYTES {
        return Err("DECORATION_IMAGE_TOO_LARGE".into());
    }
    let mut reader = ImageReader::new(Cursor::new(bytes))
        .with_guessed_format()
        .map_err(|_| "DECORATION_IMAGE_INVALID")?;
    let mut limits = Limits::default();
    limits.max_image_width = Some(MAX_EXCHANGE_EDGE);
    limits.max_image_height = Some(MAX_EXCHANGE_EDGE);
    limits.max_alloc = Some(96 * 1024 * 1024);
    reader.limits(limits);
    Ok(reader)
}

pub(crate) fn exchange_dimensions(bytes: &[u8]) -> Result<(u32, u32), String> {
    let reader = reader(bytes)?;
    if reader.format() != Some(ImageFormat::Png) {
        return Err("DECORATION_IMAGE_INVALID".into());
    }
    let (width, height) = reader
        .into_dimensions()
        .map_err(|_| "DECORATION_IMAGE_INVALID")?;
    if width == 0 || height == 0 || width > MAX_EXCHANGE_EDGE || height > MAX_EXCHANGE_EDGE {
        return Err("DECORATION_IMAGE_TOO_LARGE".into());
    }
    Ok((width, height))
}

pub(crate) fn require_transparent_decoration(bytes: &[u8]) -> Result<(), String> {
    let reader = reader(bytes)?;
    if !matches!(reader.format(), Some(ImageFormat::Png | ImageFormat::WebP)) {
        return Err("DECORATION_REQUIRES_ALPHA".into());
    }
    let image = reader.decode().map_err(|_| "DECORATION_IMAGE_INVALID")?;
    if !image.color().has_alpha() || !image.pixels().any(|(_, _, pixel)| pixel.0[3] == 0) {
        return Err("DECORATION_REQUIRES_ALPHA".into());
    }
    if !image.pixels().any(|(_, _, pixel)| pixel.0[3] > 0) {
        return Err("DECORATION_IMAGE_INVALID".into());
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use image::{codecs::png::PngEncoder, ExtendedColorType, ImageEncoder};

    #[test]
    fn decoration_requires_real_alpha_and_a_visible_mark() {
        let encode = |pixels: [u8; 8]| {
            let mut png = Vec::new();
            PngEncoder::new(&mut png)
                .write_image(&pixels, 2, 1, ExtendedColorType::Rgba8)
                .unwrap();
            png
        };
        let transparent = encode([0, 0, 0, 0, 120, 60, 40, 180]);
        assert_eq!(exchange_dimensions(&transparent).unwrap(), (2, 1));
        assert!(require_transparent_decoration(&transparent).is_ok());
        assert!(require_transparent_decoration(&encode([0; 8])).is_err());
        assert_eq!(
            require_transparent_decoration(&encode([255; 8])).unwrap_err(),
            "DECORATION_REQUIRES_ALPHA"
        );
    }
}

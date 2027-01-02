use image::{RgbImage, RgbaImage};

use super::runtime::Residual;

const GRID: u32 = 6;
const RADIUS: usize = 4;
const WINDOW: usize = 2 * RADIUS + 1;
const MIN_TEXTURE: f32 = 2.0;

#[derive(Clone, Copy, Debug)]
pub(super) struct Tile {
    x: u32,
    y: u32,
    width: u32,
    height: u32,
    coverage: f32,
}

impl Tile {
    pub(super) fn can_mark(self) -> bool {
        self.coverage >= 0.25
    }

    pub(super) fn crop(self, image: &RgbaImage) -> RgbImage {
        RgbImage::from_fn(self.width, self.height, |x, y| {
            let [r, g, b, _] = image.get_pixel(self.x + x, self.y + y).0;
            image::Rgb([r, g, b])
        })
    }

    pub(super) fn blend(self, source: &mut RgbaImage, residual: &Residual, texture: &[f32]) {
        for y in 0..self.height {
            for x in 0..self.width {
                let index = ((self.y + y) * source.width() + self.x + x) as usize;
                let detail = ((texture[index] - MIN_TEXTURE) / 1.5).clamp(0.0, 1.0);
                let distance = x.min(self.width - 1 - x).min(y).min(self.height - 1 - y);
                let weight = detail * (distance as f32 / 8.0).min(1.0);
                let original = source.get_pixel_mut(self.x + x, self.y + y);
                if weight > 0.0 && original[3] > 0 {
                    for (channel, delta) in residual
                        .at(x, y, self.width, self.height)
                        .into_iter()
                        .enumerate()
                    {
                        let sample = f32::from(original[channel]) + 255.0 * delta * weight;
                        original[channel] = sample.round_ties_even() as u8;
                    }
                }
            }
        }
    }
}

pub(super) fn rank(width: u32, height: u32, texture: &[f32]) -> Vec<Tile> {
    // Use the same normalized grid when reading a resized export.
    let boundary = |step, dimension| {
        (f64::from(step) * f64::from(dimension) / f64::from(GRID)).round_ties_even() as u32
    };
    let mut tiles = Vec::with_capacity(25);
    for x_step in (0..GRID - 1).rev() {
        for y_step in (0..GRID - 1).rev() {
            let x = boundary(x_step, width);
            let y = boundary(y_step, height);
            let right = boundary(x_step + 2, width);
            let bottom = boundary(y_step + 2, height);
            let textured = (y..bottom)
                .map(|row| {
                    let start = (row * width + x) as usize;
                    texture[start..start + (right - x) as usize]
                        .iter()
                        .filter(|value| **value > MIN_TEXTURE)
                        .count()
                })
                .sum::<usize>();
            let area = (right - x) * (bottom - y);
            tiles.push(Tile {
                x,
                y,
                width: right - x,
                height: bottom - y,
                coverage: textured as f32 / area as f32,
            });
        }
    }
    tiles.sort_by(|left, right| right.coverage.total_cmp(&left.coverage));
    tiles
}

fn reflect(index: isize, len: usize) -> usize {
    let index = index.rem_euclid(2 * len as isize) as usize;
    if index < len {
        index
    } else {
        2 * len - index - 1
    }
}

/// Local luminance standard deviation over a reflected 9 × 9 window. The
/// rolling sums keep memory proportional to one map plus nine scan lines.
pub(super) fn measure(image: &RgbaImage) -> Vec<f32> {
    let width = image.width() as usize;
    let height = image.height() as usize;
    let mut detail = Vec::with_capacity(width * height);
    let mut columns = vec![[0.0_f64; 2]; width];
    let mut rows = vec![vec![[0.0_f64; 2]; width]; WINDOW];
    for row_index in 0..height + WINDOW - 1 {
        let source_row = reflect(row_index as isize - RADIUS as isize, height);
        let bytes = &image.as_raw()[4 * width * source_row..4 * width * (source_row + 1)];
        let luminance = |index: isize| {
            let pixel = 4 * reflect(index, width);
            0.299 * f64::from(bytes[pixel])
                + 0.587 * f64::from(bytes[pixel + 1])
                + 0.114 * f64::from(bytes[pixel + 2])
        };
        let mut sum = 0.0;
        let mut squares = 0.0;
        for offset in -(RADIUS as isize)..=RADIUS as isize {
            let light = luminance(offset);
            sum += light;
            squares += light * light;
        }
        let slot = &mut rows[row_index % WINDOW];
        for (x, (column, prior)) in columns.iter_mut().zip(slot).enumerate() {
            column[0] += sum - prior[0];
            column[1] += squares - prior[1];
            *prior = [sum, squares];
            let subtract = luminance(x as isize - RADIUS as isize);
            let add = luminance(x as isize + RADIUS as isize + 1);
            sum += add - subtract;
            squares += add * add - subtract * subtract;
        }
        if row_index + 1 >= WINDOW {
            let area = (WINDOW * WINDOW) as f64;
            detail.extend(columns.iter().map(|[sum, squares]| {
                let mean = sum / area;
                (squares / area - mean * mean).max(0.0).sqrt() as f32
            }));
        }
    }
    detail
}

#[cfg(test)]
mod tests {
    use super::*;
    use image::Rgba;

    #[test]
    fn texture_gate_and_blend_protect_flat_color_borders_and_alpha() {
        let mut image = RgbaImage::from_pixel(192, 180, Rgba([150, 190, 230, 255]));
        assert!(rank(192, 180, &measure(&image))
            .iter()
            .all(|tile| !tile.can_mark()));
        for y in 90..180 {
            for x in 96..192 {
                image.put_pixel(x, y, Rgba([30 + ((x + y) % 2) as u8 * 100, 80, 120, 220]));
            }
        }
        let original = image.clone();
        let texture = measure(&image);
        let tile = rank(192, 180, &texture)[0];
        assert_eq!(
            (tile.x, tile.y, tile.width, tile.height),
            (128, 120, 64, 60)
        );
        let candidate = Residual::fixture(tile.width, tile.height, [0.25; 3]);
        tile.blend(&mut image, &candidate, &texture);
        assert_ne!(image.get_pixel(144, 140), original.get_pixel(144, 140));
        for (x, y, p) in image.enumerate_pixels() {
            let before = original.get_pixel(x, y);
            assert_eq!(p[3], before[3]);
            if x <= 128 || x == 191 || y <= 120 || y == 179 {
                assert_eq!(p, before);
            }
        }
    }

    #[test]
    fn moving_window_matches_direct_variance_including_corners() {
        let image = RgbaImage::from_fn(19, 11, |x, y| {
            let light = ((x * 11 + y * 23) % 255) as u8;
            Rgba([light, light, light, 255])
        });
        let texture = measure(&image);
        for (x, y) in [(0, 0), (4, 10), (11, 9), (18, 10), (9, 6)] {
            let mut samples = Vec::new();
            for j in -4..=4 {
                for i in -4..=4 {
                    samples.push(f32::from(
                        image.get_pixel(reflect(x + i, 19) as u32, reflect(y + j, 11) as u32)[0],
                    ));
                }
            }
            let mean = samples.iter().sum::<f32>() / 81.0;
            let expected = (samples
                .iter()
                .map(|light| (light - mean).powi(2))
                .sum::<f32>()
                / 81.0)
                .sqrt();
            assert!((texture[(y * 19 + x) as usize] - expected).abs() < 0.0001);
        }
    }
}

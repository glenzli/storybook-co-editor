use sha2::{Digest, Sha256};

const DOMAIN: &[u8] = b"Storybook.PixelSeal.v1:";
pub(super) const BIT_COUNT: usize = 256;

fn checksum(identifier: &[u8]) -> [u8; 3] {
    let mut hasher = Sha256::new();
    hasher.update(DOMAIN);
    hasher.update(identifier);
    let hash = hasher.finalize();
    [hash[0], hash[1], hash[2]]
}

pub(super) fn encode(code: &str) -> Option<[u8; 32]> {
    let mut packet = [0_u8; 8];
    hex::decode_to_slice(code, &mut packet[..5]).ok()?;
    let tag = checksum(&packet[..5]);
    packet[5..].copy_from_slice(&tag);
    Some(std::array::from_fn(|index| packet[index % 8]))
}

pub(super) fn decode(logits: &[f32]) -> Option<String> {
    if logits.len() != BIT_COUNT || !logits.iter().all(|value| value.is_finite()) {
        return None;
    }
    let mut packet = [0_u8; 8];
    let mut majority = [0_u8; 8];
    for bit in 0..64 {
        let evidence = [
            logits[bit],
            logits[bit + 64],
            logits[bit + 128],
            logits[bit + 192],
        ];
        let soft_vote = evidence.iter().sum::<f32>() > 0.0;
        let positive = evidence.iter().filter(|logit| **logit > 0.0).count();
        let majority_vote = positive > 2 || positive == 2 && soft_vote;
        packet[bit / 8] |= u8::from(soft_vote) << (7 - bit % 8);
        majority[bit / 8] |= u8::from(majority_vote) << (7 - bit % 8);
    }
    // An isolated overconfident repeat can dominate a soft vote after
    // resampling. Only consider the majority packet with an exact checksum.
    [packet, majority]
        .iter()
        .find(|packet| checksum(&packet[..5]) == packet[5..])
        .map(|packet| hex::encode_upper(&packet[..5]))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn repeated_payload_retains_leading_zeroes_and_rejects_invalid_checksum() {
        let bytes = encode("012345aBcD").unwrap();
        assert_eq!(&bytes[..5], &[0x01, 0x23, 0x45, 0xAB, 0xCD]);
        let mut logits: [f32; BIT_COUNT] = std::array::from_fn(|index| {
            if bytes[index / 8] & (1 << (7 - index % 8)) == 0 {
                -1.0
            } else {
                1.0
            }
        });
        logits[0] *= -5.0;
        assert_eq!(decode(&logits).as_deref(), Some("012345ABCD"));
        for i in [63, 127, 191, 255] {
            logits[i] *= -1.0;
        }
        assert!(decode(&logits).is_none());
        assert!(decode(&[0.0; BIT_COUNT]).is_none());
        assert!(encode("bad").is_none());
    }
}

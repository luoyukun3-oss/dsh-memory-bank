//! Numeric postings worker. Each bucket has independent document and token ordinals.
//! The caller supplies log factors so both matchers round every weight identically.
use serde::Deserialize;
use serde_json::json;
use std::collections::HashMap;
use std::io::{self, BufRead, Write};

const VERSION: u32 = 1;
type Rows = Vec<(usize, f64, u32)>;

#[derive(Deserialize)]
struct Message {
    v: u32,
    id: u64,
    slot: usize,
    #[serde(flatten)]
    command: Command,
}

#[derive(Deserialize)]
#[serde(tag = "op", rename_all = "lowercase")]
enum Command {
    Init {
        docs: Vec<Vec<u32>>,
        factors: Vec<f64>,
    },
    Match {
        terms: Vec<(u32, f64, bool)>,
    },
}

#[derive(Default)]
struct Index {
    size: usize,
    lists: HashMap<u32, Vec<(usize, usize)>>,
    factors: Vec<f64>,
}

impl Index {
    fn new(docs: Vec<Vec<u32>>, factors: Vec<f64>) -> Result<Self, &'static str> {
        let mut index = Self {
            size: docs.len(),
            factors,
            ..Self::default()
        };
        for (pos, words) in docs.into_iter().enumerate() {
            for word in words {
                let list = index.lists.entry(word).or_default();
                if let Some((_, count)) = list.last_mut().filter(|(row, _)| *row == pos) {
                    *count += 1;
                    if *count >= index.factors.len() {
                        return Err("missing weight");
                    }
                } else {
                    list.push((pos, 1));
                }
            }
        }
        if index.factors.len() < 2 || index.factors.iter().any(|f| !f.is_finite()) {
            return Err("bad factors");
        }
        Ok(index)
    }

    fn matches(&self, terms: &[(u32, f64, bool)]) -> Rows {
        let mut state = vec![(0.0, 0u32, false); self.size];
        let mut touched = Vec::new();
        for &(token, weight, expansion) in terms {
            let Some(list) = self.lists.get(&token) else {
                continue;
            };
            let rare = list.len() as f64 <= 1.0_f64.max(0.1 * self.size as f64);
            for &(row, freq) in list {
                let (score, covered, keep) = &mut state[row];
                if *covered == 0 && !*keep {
                    touched.push(row);
                }
                *score += weight * self.factors[freq];
                *covered += u32::from(!expansion);
                *keep |= expansion || rare;
            }
        }
        touched.sort_unstable();
        touched
            .into_iter()
            .filter_map(|row| {
                let (score, covered, keep) = state[row];
                (covered >= 2 || keep).then_some((row, score, covered))
            })
            .collect()
    }
}

fn main() -> Result<(), Box<dyn std::error::Error>> {
    let mut indexes: [Option<Index>; 2] = [None, None];
    let mut out = io::BufWriter::new(io::stdout().lock());
    for line in io::stdin().lock().lines() {
        let Message {
            v,
            id,
            slot,
            command,
        } = serde_json::from_str(&line?)?;
        if v != VERSION || slot >= indexes.len() {
            return Err("incompatible request".into());
        }
        let result = match command {
            Command::Init { docs, factors } => {
                let index = Index::new(docs, factors)?;
                let stats = json!([index.size, index.lists.len()]);
                indexes[slot] = Some(index);
                stats
            }
            Command::Match { terms } => {
                let index = indexes[slot].as_ref().ok_or("not initialized")?;
                json!(index.matches(&terms))
            }
        };
        writeln!(
            out,
            "{}",
            json!({"v": VERSION, "id": id, "slot": slot, "result": result})
        )?;
        out.flush()?;
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn repeated_terms_and_expansions() {
        let idx = Index::new(vec![vec![2, 1, 2], vec![1], vec![1, 3]], vec![0., 1., 1.69]).unwrap();
        assert!(idx.matches(&[(1, 1., false)]).is_empty());
        assert_eq!(idx.matches(&[(2, 1., false)]), vec![(0, 1.69, 1)]);
        assert_eq!(idx.matches(&[(3, 1., true)]), vec![(2, 1., 0)]);
        let both = idx.matches(&[(3, 1., false), (2, 1., false), (1, 0.5, false)]);
        assert_eq!(both, vec![(0, 2.19, 2), (2, 1.5, 2)]);
    }

    #[test]
    fn fails_without_enough_weights() {
        assert!(Index::new(vec![vec![2, 2]], vec![0., 1.]).is_err());
    }
}

//! The clipboard carries coordinates, not an editable PDF program. Only the
//! four operations below can cross the boundary in either direction.
use super::{parse_hex, AppError, EditObjectIn};
use crate::pdf_engine::text_edit::encode::fmt_precise;
use serde::{de, Deserialize, Serialize};
use std::{fmt, marker::PhantomData};

pub(crate) const MAX_COMMANDS: usize = 2048;
pub(crate) const MAX_DOCUMENT_COMMANDS: usize = 32_768;
pub(crate) const MAX_DASH: usize = 64;

// Don't allocate an arbitrary command list (or even a single arbitrary
// coordinate list) before discovering that the request exceeds its budget.
struct Limited<T, const N: usize>(Vec<T>);

impl<'de, T: Deserialize<'de>, const N: usize> Deserialize<'de> for Limited<T, N> {
    fn deserialize<D: de::Deserializer<'de>>(d: D) -> Result<Self, D::Error> {
        struct List<T, const N: usize>(PhantomData<T>);
        impl<'de, T: Deserialize<'de>, const N: usize> de::Visitor<'de> for List<T, N> {
            type Value = Limited<T, N>;
            fn expecting(&self, out: &mut fmt::Formatter<'_>) -> fmt::Result {
                write!(out, "up to {N} vector entries")
            }
            fn visit_seq<A: de::SeqAccess<'de>>(self, mut seq: A) -> Result<Self::Value, A::Error> {
                let mut items = Vec::new();
                while let Some(item) = seq.next_element()? {
                    if items.len() == N {
                        return Err(de::Error::invalid_length(N + 1, &self));
                    }
                    items.push(item);
                }
                Ok(Limited(items))
            }
        }
        d.deserialize_seq(List::<T, N>(PhantomData))
    }
}

fn commands<'de, D: de::Deserializer<'de>>(d: D) -> Result<Vec<Vec<f64>>, D::Error> {
    let list = Limited::<Limited<f64, 7>, MAX_COMMANDS>::deserialize(d)?;
    Ok(list.0.into_iter().map(|entry| entry.0).collect())
}

fn dash<'de, D: de::Deserializer<'de>>(d: D) -> Result<Vec<f64>, D::Error> {
    Ok(Limited::<f64, MAX_DASH>::deserialize(d)?.0)
}

fn default_miter() -> f64 {
    10.
}

#[derive(Debug, Clone, Deserialize, Serialize, PartialEq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct VectorPath {
    /// Top-left relative to the displayed frame: move, line, cubic, close.
    #[serde(deserialize_with = "commands")]
    pub commands: Vec<Vec<f64>>,
    #[serde(default)]
    pub even_odd: bool,
    #[serde(default)]
    pub line_cap: u8,
    #[serde(default)]
    pub line_join: u8,
    #[serde(default = "default_miter")]
    pub miter_limit: f64,
    #[serde(default, deserialize_with = "dash")]
    pub dash: Vec<f64>,
    #[serde(default)]
    pub dash_offset: f64,
}

impl VectorPath {
    pub(crate) fn valid(&self) -> bool {
        if !(2..=MAX_COMMANDS).contains(&self.commands.len())
            || self.line_cap > 2
            || self.line_join > 2
            || !(1.0..=1000.0).contains(&self.miter_limit)
            || self.dash.len() > MAX_DASH
            || !self.dash.iter().all(|n| (0.0..=100_000.).contains(n))
            || (!self.dash.is_empty() && !self.dash.iter().any(|n| *n > 0.))
            || !(0.0..=100_000.).contains(&self.dash_offset)
        {
            return false;
        }
        let mut started = false;
        let mut drawn = false;
        for cmd in &self.commands {
            let Some((op, values)) = cmd.split_first() else {
                return false;
            };
            if !values.iter().all(|n| (0.0..=1.).contains(n)) {
                return false;
            }
            match (*op, values.len()) {
                (0., 2) if !started || drawn => {
                    started = true;
                    drawn = false;
                }
                (1., 2) | (2., 6) if started => drawn = true,
                (3., 0) if drawn => {}
                _ => return false,
            }
        }
        drawn
    }
}

pub(crate) fn valid_width(width: f64) -> bool {
    (0.01..=2048.).contains(&width)
}

pub(super) fn invalid() -> AppError {
    AppError::new(
        "INVALID_VECTOR",
        "Can't save this drawing",
        "A copied path is invalid or too complex. Remove it or copy a smaller selection.",
    )
}

fn color(value: Option<&str>) -> Result<Option<(f64, f64, f64)>, AppError> {
    match value {
        None | Some("none" | "transparent") => Ok(None),
        Some(s)
            if s.len() == 7
                && s.starts_with('#')
                && s.bytes().skip(1).all(|c| c.is_ascii_hexdigit()) =>
        {
            Ok(Some(parse_hex(Some(s), (0., 0., 0.))))
        }
        _ => Err(invalid()),
    }
}

pub(super) fn validate(obj: &EditObjectIn) -> Result<(), AppError> {
    let EditObjectIn::Vector {
        rect,
        path,
        stroke,
        fill,
        stroke_width,
        opacity,
        object_rotate,
        ..
    } = obj
    else {
        return Err(invalid());
    };
    let fill = color(fill.as_deref())?;
    let stroke = color(stroke.as_deref())?;
    if (fill.is_none() && stroke.is_none())
        || !valid_width(stroke_width.unwrap_or(1.))
        || !(0.05..=1.).contains(&opacity.unwrap_or(1.))
        || !(-3600.0..=3600.).contains(object_rotate)
        || ![
            rect.x,
            rect.y,
            rect.w,
            rect.h,
            rect.x + rect.w,
            rect.y + rect.h,
        ]
        .iter()
        .all(|n| n.abs() <= 1e9)
        || rect.w < 0.5
        || rect.h < 0.5
        || !path.valid()
    {
        return Err(invalid());
    }
    Ok(())
}

pub(super) fn draw(
    out: &mut String,
    obj: &EditObjectIn,
    (x, y, w, h): (f64, f64, f64, f64),
) -> Result<(), AppError> {
    validate(obj)?;
    let EditObjectIn::Vector {
        path,
        fill,
        stroke,
        stroke_width,
        ..
    } = obj
    else {
        return Err(invalid());
    };
    let fill = color(fill.as_deref())?;
    let stroke = color(stroke.as_deref())?;
    let number = |v| fmt_precise(v).map_err(|_| invalid());
    if let Some((r, g, b)) = fill {
        out.push_str(&format!(
            "{} {} {} rg\n",
            number(r)?,
            number(g)?,
            number(b)?
        ));
    }
    if let Some((r, g, b)) = stroke {
        out.push_str(&format!(
            "{} {} {} RG\n{} w {} J {} j {} M\n",
            number(r)?,
            number(g)?,
            number(b)?,
            number(stroke_width.unwrap_or(1.))?,
            path.line_cap,
            path.line_join,
            number(path.miter_limit)?
        ));
        let pattern = path
            .dash
            .iter()
            .map(|v| number(*v))
            .collect::<Result<Vec<_>, _>>()?;
        out.push_str(&format!(
            "[{}] {} d\n",
            pattern.join(" "),
            number(path.dash_offset)?
        ));
    }
    for command in &path.commands {
        let Some((op, args)) = command.split_first() else {
            return Err(invalid());
        };
        for pair in args.chunks_exact(2) {
            let [u, v] = pair else { return Err(invalid()) };
            out.push_str(&format!(
                "{} {} ",
                number(x + u * w)?,
                number(y + (1. - v) * h)?
            ));
        }
        out.push_str(match *op {
            0. => "m\n",
            1. => "l\n",
            2. => "c\n",
            3. => "h\n",
            _ => return Err(invalid()),
        });
    }
    out.push_str(match (fill.is_some(), stroke.is_some(), path.even_odd) {
        (true, true, true) => "B*\n",
        (true, true, false) => "B\n",
        (true, false, true) => "f*\n",
        (true, false, false) => "f\n",
        (false, true, _) => "S\n",
        _ => return Err(invalid()),
    });
    Ok(())
}

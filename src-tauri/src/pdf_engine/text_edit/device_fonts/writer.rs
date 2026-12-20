//! qpdf JSON for the narrow subset of objects *we* just created. Original
//! dictionaries and unknown values are always kept verbatim by ResourcePatch.
use super::{unavailable, Program};
use crate::{error::AppError, pdf_engine::render};
use lopdf::{Dictionary, Document, Object, ObjectId};
use serde_json::{json, Map, Value};

fn dictionary(d: &Dictionary) -> Result<Value, AppError> {
    let mut data = Map::new();
    for (k, v) in d.iter() {
        data.insert(
            format!("/{}", std::str::from_utf8(k).map_err(|_| unavailable())?),
            value(v)?,
        );
    }
    Ok(Value::Object(data))
}

fn value(obj: &Object) -> Result<Value, AppError> {
    Ok(match obj {
        Object::Name(b) => Value::String(format!(
            "/{}",
            std::str::from_utf8(b).map_err(|_| unavailable())?
        )),
        Object::String(b, _) => Value::String(format!(
            "u:{}",
            std::str::from_utf8(b).map_err(|_| unavailable())?
        )),
        Object::Reference((n, g)) => Value::String(format!("{n} {g} R")),
        Object::Integer(n) => Value::from(*n),
        Object::Dictionary(d) => dictionary(d)?,
        Object::Array(a) => Value::Array(a.iter().map(value).collect::<Result<_, _>>()?),
        _ => return Err(unavailable()),
    })
}

impl Program {
    pub fn stage(
        &self,
        doc: &mut Document,
        objects: &mut Map<String, Value>,
    ) -> Result<(ObjectId, usize), AppError> {
        let start = doc.max_id;
        let font = self.attach(doc)?;
        let mut cost = 0usize;
        for n in start + 1..=doc.max_id {
            let entry = match doc.objects.get(&(n, 0)).ok_or_else(unavailable)? {
                Object::Stream(s) => {
                    json!({"stream": {"dict":dictionary(&s.dict)?, "data":render::base64(&s.content)}})
                }
                other => json!({"value":value(other)?}),
            };
            cost =
                cost.saturating_add(serde_json::to_vec(&entry).map_err(|_| unavailable())?.len());
            if objects.insert(format!("obj:{n} 0 R"), entry).is_some() {
                return Err(unavailable());
            }
        }
        Ok((font, cost))
    }
}

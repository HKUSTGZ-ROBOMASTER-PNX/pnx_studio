//! Lookup tables for the current image. Descriptors stay in their original
//! tree for DAP. An index contains paths into that tree, never live values.
use std::collections::HashMap;
use studio_core::VariableDescriptor;

#[derive(Default)]
pub(super) struct Catalog {
    pub roots: Vec<VariableDescriptor>,
    index: Index,
}

#[derive(Default)]
struct Index {
    entries: Vec<Entry>,
    exact: HashMap<String, usize>,
    short: HashMap<String, Option<usize>>,
    containers: Vec<usize>,
}

struct Entry {
    path: Box<[usize]>,
    reference: usize,
}

impl Index {
    fn visit(&mut self, items: &[VariableDescriptor], path: &mut Vec<usize>) {
        for (i, item) in items.iter().enumerate() {
            path.push(i);
            let id = self.entries.len();
            self.exact.insert(item.id.clone(), id);
            if item.expression != item.id {
                self.exact.insert(item.expression.clone(), id);
            }
            // Two structures can both have a member named "speed". A short
            // form is valid only when unambiguous. Full names always win.
            if item.name != item.expression {
                self.short
                    .entry(item.name.clone())
                    .and_modify(|v| *v = None)
                    .or_insert(Some(id));
            }
            let reference = if item.children.is_empty() {
                0
            } else {
                self.containers.push(id);
                self.containers.len() + 3
            };
            self.entries.push(Entry {
                path: path.clone().into_boxed_slice(),
                reference,
            });
            self.visit(&item.children, path);
            path.pop();
        }
    }
}

impl Catalog {
    pub fn new(roots: Vec<VariableDescriptor>) -> Self {
        let mut index = Index::default();
        index.visit(&roots, &mut Vec::new());
        Self { roots, index }
    }

    fn item(&self, id: usize) -> &VariableDescriptor {
        let path = &self.index.entries[id].path;
        let mut item = &self.roots[path[0]];
        for &index in &path[1..] {
            item = &item.children[index];
        }
        item
    }

    pub fn find(&self, key: &str) -> Option<&VariableDescriptor> {
        let id = self
            .index
            .exact
            .get(key)
            .copied()
            .or_else(|| self.index.short.get(key).copied().flatten())?;
        Some(self.item(id))
    }

    pub fn reference(&self, item: &VariableDescriptor) -> usize {
        self.index.entries[self.index.exact[&item.id]].reference
    }

    pub fn children(&self, reference: u64) -> Result<&[VariableDescriptor], String> {
        if reference == 2 {
            return Ok(&self.roots);
        }
        let id = reference
            .checked_sub(4)
            .and_then(|n| usize::try_from(n).ok())
            .and_then(|i| self.index.containers.get(i))
            .ok_or_else(|| format!("unknown variable reference: {reference}"))?;
        Ok(&self.item(*id).children)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use studio_probe::{Backend, MockBackend};

    #[test]
    fn paths_resolve_names_ids_and_dap_container_references() {
        let mut roots = MockBackend::default().catalog();
        let mut duplicate = roots[1].children[0].clone();
        duplicate.expression = "other.roll".into();
        duplicate.id = "mock.other.roll".into();
        roots.push(duplicate);
        let catalog = Catalog::new(roots);
        assert!(catalog.find("roll").is_none());
        assert_eq!(catalog.find("imu.roll").unwrap().id, "mock.imu.roll");
        assert_eq!(
            catalog.find("mock.imu.roll").unwrap().expression,
            "imu.roll"
        );
        assert_eq!(catalog.find("pitch").unwrap().expression, "imu.pitch");
        assert_eq!(catalog.reference(catalog.find("signal").unwrap()), 4);
        assert_eq!(catalog.reference(catalog.find("imu").unwrap()), 5);
        assert_eq!(catalog.reference(catalog.find("pitch").unwrap()), 0);
        assert_eq!(catalog.children(2).unwrap().len(), 6);
        assert_eq!(catalog.children(5).unwrap()[2].expression, "imu.yaw");
        assert_eq!(catalog.children(6).unwrap()[0].expression, "g_acq_ring");
        for invalid in [0, 1, 3, 7, u64::MAX] {
            assert!(catalog.children(invalid).is_err());
        }
    }
}

pub mod body;
pub mod config;
pub mod cors;
pub mod csp;
pub mod error;
pub mod frontend;
pub mod note;
pub mod rate_limit;
pub mod status;
pub mod store;
pub mod stream;

use config::Config;
use frontend::Frontend;
use store::Store;

pub struct AppState {
    pub config: Config,
    pub store: Store,
    pub frontend: Frontend,
}

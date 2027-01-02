#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

fn main() {
    if let Some(code) = hearthlens_lib::updater::handle_cli_update_args() {
        std::process::exit(code);
    }
    hearthlens_lib::run()
}

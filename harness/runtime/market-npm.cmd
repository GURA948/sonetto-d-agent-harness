@echo off
setlocal
set "npm_config_store_dir="
set "npm_config_manage_package_manager_versions="
set "npm_config_verify_deps_before_run="
"%SONETTO_DSH_PM_NODE%" "%~dp0npm\bin\npm-cli.js" %*

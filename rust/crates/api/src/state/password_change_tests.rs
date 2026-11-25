use super::*;

#[tokio::test]
async fn password_change_revokes_previously_issued_access_tokens_and_refresh_tokens() {
    let data = tempfile::tempdir().unwrap();
    let state = AppState::new(AppConfig {
        data_dir: data.path().into(),
        jwt_secret: "password-change-revocation-secret".into(),
        ..AppConfig::default()
    })
    .unwrap();
    let user = state
        .create_local_user_for_test("synthetic-user", "previous-password")
        .unwrap();
    let auth = state
        .issue_auth_result_for_public_user(user.clone())
        .unwrap();
    state.validate_auth_generation(&user.id, 0).unwrap();
    let authenticated = AuthenticatedUser {
        user_id: user.id.clone(),
        username: user.username.clone(),
    };

    assert_eq!(
        state
            .change_password(&authenticated, "wrong-password", "replacement-password")
            .unwrap(),
        ChangePasswordResult::InvalidCurrentPassword
    );
    state.validate_auth_generation(&user.id, 0).unwrap();

    assert_eq!(
        state
            .change_password(&authenticated, "previous-password", "replacement-password")
            .unwrap(),
        ChangePasswordResult::Changed
    );
    assert_eq!(
        state.validate_auth_generation(&user.id, 0),
        Err("Token has been revoked".to_string())
    );
    state.validate_auth_generation(&user.id, 1).unwrap();
    assert!(state
        .refresh_auth(&auth.tokens.refresh_token)
        .await
        .unwrap()
        .is_none());
}

-- Intentions et confirmations de paiement Orange Money WebPay.
-- A appliquer sur la base existante avant d'activer le parcours en production.
CREATE TABLE IF NOT EXISTS `orange_money_transactions` (
  `id` BIGINT NOT NULL AUTO_INCREMENT,
  `order_id` VARCHAR(40) NOT NULL,
  `target_type` ENUM('contract','document') NOT NULL,
  `target_id` INT NOT NULL,
  `id_utilisateur` INT NOT NULL,
  `id_paiement` INT DEFAULT NULL,
  `amount` INT NOT NULL,
  `currency` CHAR(3) NOT NULL,
  `status` ENUM('pending','success','failed','expired') NOT NULL DEFAULT 'pending',
  `pay_token` VARCHAR(255) DEFAULT NULL,
  `notification_token_hash` CHAR(64) DEFAULT NULL,
  `payment_url` TEXT DEFAULT NULL,
  `operator_transaction_id` VARCHAR(100) DEFAULT NULL,
  `provider_status` VARCHAR(30) DEFAULT NULL,
  `last_status_check_at` DATETIME DEFAULT NULL,
  `notification_received_at` DATETIME DEFAULT NULL,
  `date_creation` DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  `date_modification` DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  PRIMARY KEY (`id`),
  UNIQUE KEY `uq_orange_money_order_id` (`order_id`),
  KEY `idx_orange_money_target` (`target_type`, `target_id`, `id_utilisateur`, `status`),
  KEY `idx_orange_money_user` (`id_utilisateur`, `date_creation`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

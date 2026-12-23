import org.jetbrains.compose.desktop.application.dsl.TargetFormat

plugins {
    alias(libs.plugins.kotlin.jvm)
    alias(libs.plugins.kotlin.serialization)
    alias(libs.plugins.kotlin.compose)
    alias(libs.plugins.compose)
}

kotlin { jvmToolchain(21) }

dependencies {
    implementation("au.thomasfoster.legation:legation-compose:0.0.0-prototype")
    implementation(compose.desktop.currentOs)
    implementation(compose.material3)
    implementation(libs.coroutines.swing)
}

compose.desktop {
    application {
        mainClass = "todo.MainKt"
        nativeDistributions {
            targetFormats(TargetFormat.Dmg, TargetFormat.Msi, TargetFormat.Deb)
            packageName = "legation-compose-todo"
        }
    }
}

// Renders the UI headlessly to a PNG, against a running sync server.
tasks.register<JavaExec>("screenshot") {
    group = "application"
    mainClass = "todo.ScreenshotKt"
    classpath = sourceSets["main"].runtimeClasspath
    args = listOf(layout.buildDirectory.file("screenshot.png").get().asFile.path)
}

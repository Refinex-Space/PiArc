import java.nio.file.Files;
import java.nio.file.Path;
import java.nio.file.StandardOpenOption;

public final class ProjectCheck {
    public static void main(String[] args) throws Exception {
        int units = Integer.parseInt(Files.readString(Path.of("units.txt")).strip());
        boolean passed = units * 25 == 100 && Runtime.version().feature() == 17;
        Files.writeString(Path.of("target", "project-check.txt"),
                Runtime.version().feature() + "\t" + System.getProperty("java.home") + "\t" + passed + "\n",
                StandardOpenOption.CREATE, StandardOpenOption.APPEND);
        if (!passed) {
            throw new AssertionError("The invoice must total 100 cents on the declared JDK 17");
        }
    }
}
